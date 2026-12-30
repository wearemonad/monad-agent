import type {
  SDKMessage,
  SessionCronSummary,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type BackgroundTask,
  type BackgroundTaskKind,
  labelFromSummary,
  taskOutcome,
} from "../../shared/backgroundTasks";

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
type Scheduled = BackgroundTask & { prompt: string };

/** What one live session left running after its replies, read from the CLI's
 *  own messages: commands, subagents, workflows and tools in the background,
 *  plus check-ins the agent scheduled for itself. All of it lives in the CLI
 *  process, so the session must outlive it. */
export class BackgroundWork {
  private tasks = new Map<string, Task>();
  private scheduled: Scheduled[] = [];
  /** Check-ins the user cancelled. The CLI can't be told to drop one, so they
   *  are hidden here and blocked when they fire. */
  private cancelled = new Map<string, string>();
  /** Every task's name: it leaves the live set before it reports its end. */
  private labels = new Map<string, string>();
  /** Tasks that ended and that the agent hasn't been told about yet. */
  private outcomes: string[] = [];

  constructor(private onChange: (tasks: BackgroundTask[]) => void) {}

  /** Anything the process must stay up for. */
  get pending(): boolean {
    return this.tasks.size > 0 || this.scheduled.length > 0;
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
    return [...shown, ...this.scheduled.map(({ prompt: _, ...task }) => task)];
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
          this.labels.set(t.task_id, t.description);
          if (t.ambient) continue;
          const known = this.tasks.get(t.task_id);
          next.set(t.task_id, {
            id: t.task_id,
            kind: KINDS[t.task_type] ?? "tool",
            label: t.description,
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
          this.labels.get(msg.task_id) || labelFromSummary(msg.summary);
        this.outcomes.push(taskOutcome(label, msg.status));
        break;
      }
    }
  }

  /** The Stop hook's list of everything scheduled to wake this session. */
  setScheduled(crons: SessionCronSummary[]): void {
    const before = new Map(this.scheduled.map((s) => [s.id, s]));
    this.scheduled = crons
      .filter((c) => !this.cancelled.has(c.id))
      .map((c) => {
        const nextAt = "next_fire_at" in c ? c.next_fire_at : undefined;
        return {
          id: c.id,
          kind: "scheduled" as const,
          label: labelFromSummary(c.prompt),
          startedAt: before.get(c.id)?.startedAt ?? Date.now(),
          ...(typeof nextAt === "number" ? { nextAt } : {}),
          prompt: c.prompt,
        };
      });
    if (this.scheduled.length || before.size) this.onChange(this.list());
  }

  /** Cancel a scheduled check-in. False when `id` isn't one. */
  cancelScheduled(id: string): boolean {
    const task = this.scheduled.find((s) => s.id === id);
    if (!task) return false;
    this.cancelled.set(id, task.prompt);
    this.scheduled = this.scheduled.filter((s) => s.id !== id);
    this.onChange(this.list());
    return true;
  }

  /** Whether a scheduled prompt that is about to run was cancelled. */
  isCancelled(prompt: string): boolean {
    const head = prompt.slice(0, PROMPT_MATCH_CHARS);
    if (this.scheduled.some((s) => s.prompt.startsWith(head))) return false;
    return [...this.cancelled.values()].some((p) => p.startsWith(head));
  }

  /** The agent took a turn of its own: why, in one line for the thread. */
  takeWakeReason(now = Date.now()): string {
    const outcomes = this.outcomes;
    this.outcomes = [];
    if (outcomes.length) return outcomes.join(", ");
    if (this.scheduled.some((s) => s.nextAt && s.nextAt - EARLY_FIRE_MS <= now))
      return "Scheduled check-in";
    // A monitor reports events while it keeps running.
    const running = this.list().filter((t) => t.kind !== "scheduled");
    return running.length === 1
      ? `Update from “${running[0]!.label}”`
      : "Background update";
  }

  /** The agent has been told about every outcome so far. */
  outcomesDelivered(): void {
    this.outcomes = [];
  }

  /** The process is gone, and everything it ran with it. */
  clear(): void {
    if (!this.pending) return;
    this.tasks.clear();
    this.scheduled = [];
    this.onChange([]);
  }
}
