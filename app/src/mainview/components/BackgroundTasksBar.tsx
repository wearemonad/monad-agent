import { useEffect, useState } from "react";
import { AlarmClock, Check, ChevronDown, Loader2, X } from "lucide-react";
import type { BackgroundTask } from "../../shared/backgroundTasks";
import { cn } from "@/lib/utils";
import { useActiveThread, useStore } from "../store";
import { api } from "../rpc";
import { taskTime, tasksTitle } from "../lib/backgroundTasks";

/** The clock the running times read. One timer for the whole strip, and only
 *  while it is on screen. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** What this thread's agent left running (a command, a subagent) or scheduled
 *  (a check-in), on top of the composer. The agent comes back by itself when
 *  it ends; until then this is the sign that it will. */
export function BackgroundTasksBar() {
  const sessionId = useActiveThread((t) => t.resumeSessionId);
  const tasks = useStore((s) =>
    sessionId ? s.backgroundTasks[sessionId] : undefined,
  );
  if (!sessionId || !tasks?.length) return null;
  // Keyed: another thread's strip starts folded.
  return <Bar key={sessionId} sessionId={sessionId} tasks={tasks} />;
}

function Bar({
  sessionId,
  tasks,
}: {
  sessionId: string;
  tasks: BackgroundTask[];
}) {
  const [open, setOpen] = useState(false);
  const now = useNow();
  const only = tasks.length === 1 ? tasks[0] : undefined;
  return (
    <section
      aria-label="Background work"
      // Inset by the composer's corner radius (see ChatPane), so the sides
      // meet its flat top edge: any wider and they end above the curve.
      className="pointer-events-auto mx-[calc(var(--radius-lg)+--spacing(3))] rounded-t-xl border border-b-0 border-border bg-popover text-xs text-muted-foreground animate-in fade-in-0 slide-in-from-bottom-1 duration-150 ease-out"
    >
      <div className="flex h-8 items-center gap-2 px-3">
        <TaskIcon task={tasks.find(isRunning) ?? tasks[0]!} />
        {only ? (
          <TaskLine task={only} now={now} />
        ) : (
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-1 text-left hover:text-foreground"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <span className="truncate">{tasksTitle(tasks)}</span>
            <ChevronDown
              size={12}
              aria-hidden
              className={cn(
                "shrink-0 transition-[rotate] duration-150 ease-out motion-reduce:transition-none",
                !open && "-rotate-90",
              )}
            />
          </button>
        )}
        {only && !only.outcome && (
          <StopButton sessionId={sessionId} task={only} />
        )}
      </div>
      {!only && open && (
        <ul className="max-h-48 overflow-y-auto border-t border-border py-1">
          {tasks.map((task) => (
            <li key={task.id} className="flex h-7 items-center gap-2 px-3">
              <TaskIcon task={task} />
              <TaskLine task={task} now={now} />
              {!task.outcome && (
                <StopButton sessionId={sessionId} task={task} />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const isRunning = (t: BackgroundTask) => t.kind !== "scheduled" && !t.outcome;

function TaskIcon({ task }: { task: BackgroundTask }) {
  if (task.outcome === "ready")
    return <Check size={12} aria-hidden className="shrink-0 text-success" />;
  if (task.outcome === "failed")
    return <X size={12} aria-hidden className="shrink-0 text-destructive" />;
  return task.kind === "scheduled" ? (
    <AlarmClock size={12} aria-hidden className="shrink-0" />
  ) : (
    <Loader2
      size={12}
      aria-hidden
      className="shrink-0 animate-spin text-brand motion-reduce:animate-none"
    />
  );
}

function TaskLine({ task, now }: { task: BackgroundTask; now: number }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2" title={task.label}>
      <span className="truncate text-foreground/85">{task.label}</span>
      {task.progress && (
        <span className="min-w-0 shrink-[2] truncate">{task.progress}</span>
      )}
      <span className="ml-auto shrink-0 tabular-nums">
        {taskTime(task, now)}
      </span>
    </span>
  );
}

function StopButton({
  sessionId,
  task,
}: {
  sessionId: string;
  task: BackgroundTask;
}) {
  const [stopping, setStopping] = useState(false);
  const verb = task.kind === "scheduled" ? "Cancel" : "Stop";
  return (
    <button
      type="button"
      className="shrink-0 rounded px-1 hover:text-destructive disabled:opacity-50"
      aria-label={`${verb} ${task.label}`}
      disabled={stopping}
      onClick={() => {
        setStopping(true);
        void api
          .stopBackgroundTask(sessionId, task.id)
          .finally(() => setStopping(false));
      }}
    >
      {stopping ? "Stopping…" : verb}
    </button>
  );
}
