import { createHash, randomUUID } from "node:crypto";
import type {
  SDKMessage,
  SessionCronSummary,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type BackgroundTask,
  type BackgroundTaskKind,
  labelFromSummary,
  outcomesLine,
  type TaskOutcome,
} from "../../shared/backgroundTasks";
import type { GeneratedImage } from "../../shared/images";
import { redactSecrets } from "./PermissionBroker";

const KINDS: Record<string, BackgroundTaskKind> = {
  local_bash: "command",
  local_agent: "agent",
  local_workflow: "workflow",
  mcp_task: "tool",
};

/** The CLI may fire a one-shot check-in a little before the minute it
 *  reported. */
const EARLY_FIRE_MS = 2 * 60_000;
/** The CLI clips long scheduled prompts in its listing (at 1000 chars). */
const PROMPT_MATCH_CHARS = 900;

type Task = BackgroundTask & { parentId?: string };
type Scheduled = BackgroundTask & { promptHash: string; recurring: boolean };

const promptHash = (prompt: string) =>
  createHash("sha256")
    .update(prompt.slice(0, PROMPT_MATCH_CHARS))
    .digest("hex")
    .slice(0, 16);

/** Where cancelled check-ins are remembered (see sessionMeta): the CLI can't
 *  be told to drop one, so they are hidden here and blocked when they fire. */
export type Cancellations = {
  /** Check-in id → hash of its prompt. */
  read: () => Record<string, string>;
  add: (id: string, promptHash: string) => void;
};

/** Work Monad itself does for the agent while the chat goes on (making an
 *  image). */
export type Job = {
  label: string;
  /** `signal` fires when the user stops it or the session goes. */
  run: (signal: AbortSignal) => Promise<JobResult>;
};
export type JobResult = {
  ok: boolean;
  /** What to tell the agent. */
  result: string;
  images: GeneratedImage[];
};
export type StartJob = (job: Job) => void;
/** A job that ended, to be told to the agent. */
export type JobReport = JobResult & { id: string; label: string };

type RunningJob = {
  label: string;
  batch: string;
  startedAt: number;
  abort: AbortController;
  /** Set once it has ended and waits to be told. */
  result?: JobResult;
};

/** What one live session left running after its replies. Commands, subagents,
 *  workflows, tools and scheduled check-ins live in the CLI process and are
 *  read from its messages; jobs are Monad's own. The agent has to hear about
 *  all of it, so the session must outlive it. */
export class BackgroundWork {
  private tasks = new Map<string, Task>();
  private scheduled: Scheduled[] = [];
  private jobs = new Map<string, RunningJob>();
  /** Cancellations as last read, plus this process's own: a read that fails
   *  later must not bring a cancelled check-in back. */
  private cancelled: Record<string, string> = {};
  /** Every task's name: it leaves the live set before it reports its end. */
  private labels = new Map<string, string>();
  /** Tasks that ended and that the agent hasn't been told about yet. */
  private outcomes: TaskOutcome[] = [];

  constructor(
    private onChange: (tasks: BackgroundTask[]) => void,
    private cancellations: Cancellations,
  ) {}

  /** Anything the process must stay up for. */
  get pending(): boolean {
    return (
      this.tasks.size > 0 || this.scheduled.length > 0 || this.jobs.size > 0
    );
  }

  /** Whether this task is running here right now. */
  has(taskId: string): boolean {
    return this.tasks.has(taskId);
  }

  /** What the chat shows: work a subagent started counts as that subagent's. */
  list(): BackgroundTask[] {
    const shown = [...this.tasks.values()]
      .filter((t) => !t.parentId || !this.tasks.has(t.parentId))
      .map(({ parentId: _, ...task }) => task);
    return [
      ...shown,
      ...[...this.jobs].map(([id, { label, startedAt, result }]) => ({
        id,
        kind: "tool" as const,
        label,
        startedAt,
        ...(result
          ? { outcome: result.ok ? ("ready" as const) : ("failed" as const) }
          : {}),
      })),
      ...this.scheduled.map(
        ({ promptHash: _, recurring: __, ...task }) => task,
      ),
    ];
  }

  /** Follow the CLI's task messages; everything else is ignored. */
  observe(msg: SDKMessage): void {
    // A tool result goes back to the model together with every outcome so far.
    if (msg.type === "user" && !msg.parent_tool_use_id) {
      const content = msg.message.content;
      if (
        typeof content !== "string" &&
        content.some((b) => b.type === "tool_result")
      )
        this.outcomes = [];
      return;
    }
    if (msg.type !== "system") return;
    switch (msg.subtype) {
      case "background_tasks_changed": {
        const next = new Map<string, Task>();
        for (const t of msg.tasks) {
          // Shown, notified and logged; a command line can carry a key.
          const label = redactSecrets(t.description);
          this.labels.set(t.task_id, label);
          if (t.ambient) continue;
          const known = this.tasks.get(t.task_id);
          next.set(t.task_id, {
            id: t.task_id,
            kind: KINDS[t.task_type] ?? "tool",
            label,
            startedAt: known?.startedAt ?? Date.now(),
            ...(known?.progress ? { progress: known.progress } : {}),
            ...(t.parent_task_id ? { parentId: t.parent_task_id } : {}),
          });
        }
        this.tasks = next;
        this.onChange(this.list());
        break;
      }
      case "task_progress": {
        const task = this.tasks.get(msg.task_id);
        if (!task || !msg.summary || task.progress === msg.summary) break;
        this.tasks.set(msg.task_id, { ...task, progress: msg.summary });
        this.onChange(this.list());
        break;
      }
      case "task_notification": {
        if (msg.ambient || msg.skip_transcript) break;
        // Work a subagent started reports to that subagent, not to the agent.
        if ("owned_by_subagent" in msg && msg.owned_by_subagent) break;
        const label =
          this.labels.get(msg.task_id) ||
          redactSecrets(labelFromSummary(msg.summary));
        this.outcomes.push({ label, status: msg.status });
        break;
      }
    }
  }

  /** `batch` is what it was asked for with: the turn. */
  startJob(label: string, batch: string): { id: string; signal: AbortSignal } {
    const id = randomUUID();
    const abort = new AbortController();
    this.jobs.set(id, {
      label: redactSecrets(label),
      batch,
      startedAt: Date.now(),
      abort,
    });
    this.onChange(this.list());
    return { id, signal: abort.signal };
  }

  /** A job ended by itself. False when it had been stopped: nobody wants its
   *  result any more. */
  finishJob(id: string, result: JobResult): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    job.result = result;
    this.onChange(this.list());
    return true;
  }

  /** Stop a job; its name, or null when it isn't running. */
  stopJob(id: string): string | null {
    const job = this.jobs.get(id);
    if (!job || job.result) return null;
    this.jobs.delete(id);
    job.abort.abort();
    this.onChange(this.list());
    return job.label;
  }

  /** What the agent should hear now: every batch with nothing left running,
   *  in the order asked. */
  takeReports(): JobReport[] {
    const running = new Set(
      [...this.jobs.values()].filter((j) => !j.result).map((j) => j.batch),
    );
    const reports = this.finished((job) => !running.has(job.batch));
    for (const { id } of reports) this.jobs.delete(id);
    if (reports.length) this.onChange(this.list());
    return reports;
  }

  private finished(which: (job: RunningJob) => boolean): JobReport[] {
    return [...this.jobs].flatMap(([id, job]) =>
      job.result && which(job) ? [{ id, label: job.label, ...job.result }] : [],
    );
  }

  /** Reports an earlier process of this session didn't get to tell. */
  addReports(reports: JobReport[]): void {
    for (const { id, label, ...result } of reports)
      this.jobs.set(id, {
        label,
        batch: id,
        startedAt: Date.now(),
        abort: new AbortController(),
        result,
      });
  }

  /** The Stop hook's list of everything scheduled to wake this session. */
  setScheduled(crons: SessionCronSummary[]): void {
    const before = new Map(this.scheduled.map((s) => [s.id, s]));
    const cancelled = crons.length ? this.readCancelled() : {};
    this.scheduled = crons
      .filter((c) => !(c.id in cancelled))
      .map((c) => {
        const nextAt = "next_fire_at" in c ? c.next_fire_at : undefined;
        return {
          id: c.id,
          kind: "scheduled" as const,
          label: redactSecrets(labelFromSummary(c.prompt)),
          startedAt: before.get(c.id)?.startedAt ?? Date.now(),
          ...(typeof nextAt === "number" ? { nextAt } : {}),
          promptHash: promptHash(c.prompt),
          recurring: c.recurring,
        };
      });
    if (this.scheduled.length || before.size) this.onChange(this.list());
  }

  /** Cancel a scheduled check-in. False when `id` isn't one; throws, with it
   *  still listed, when the cancellation can't be saved. */
  cancelScheduled(id: string): boolean {
    const task = this.scheduled.find((s) => s.id === id);
    if (!task) return false;
    this.cancellations.add(id, task.promptHash);
    this.cancelled[id] = task.promptHash;
    this.scheduled = this.scheduled.filter((s) => s.id !== id);
    this.onChange(this.list());
    return true;
  }

  private readCancelled(): Record<string, string> {
    try {
      this.cancelled = { ...this.cancelled, ...this.cancellations.read() };
    } catch {
      // momentarily unreadable — what we know still holds
    }
    return this.cancelled;
  }

  /** Whether a scheduled prompt that is about to run was cancelled. */
  isCancelled(prompt: string): boolean {
    const hash = promptHash(prompt);
    if (this.scheduled.some((s) => s.promptHash === hash)) return false;
    return Object.values(this.readCancelled()).includes(hash);
  }

  /** The agent took a turn of its own: why, in one line for the thread. */
  takeWakeReason(now = Date.now()): string {
    const outcomes = this.outcomes;
    this.outcomes = [];
    if (outcomes.length) return outcomesLine(outcomes);
    const isDue = (s: Scheduled) =>
      !!s.nextAt && s.nextAt - EARLY_FIRE_MS <= now;
    if (this.scheduled.some(isDue)) {
      // A one-time check-in is over once it fires. The Stop hook says so too,
      // but not when the user stops this very turn.
      this.scheduled = this.scheduled.filter((s) => s.recurring || !isDue(s));
      this.onChange(this.list());
      return "Scheduled check-in";
    }
    // A monitor reports events while it keeps running.
    const [running, ...others] = this.tasks.values();
    return running && !others.length
      ? `Update from “${running.label}”`
      : "Background update";
  }

  /** The agent has been told about every outcome so far. */
  outcomesDelivered(): void {
    this.outcomes = [];
  }

  /** The process is gone, and everything it ran with it. Returns the reports
   *  of jobs that did finish. */
  clear(): JobReport[] {
    const reports = this.finished(() => true);
    if (!this.pending) return reports;
    this.tasks.clear();
    this.scheduled = [];
    for (const job of this.jobs.values()) job.abort.abort();
    this.jobs.clear();
    this.onChange([]);
    return reports;
  }
}
