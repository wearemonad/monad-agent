import type { BackgroundTask } from "../../shared/backgroundTasks";

/** "45s", "2m", "1h 5m" — how long a task has been running. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m / 60}h`;
}

/** The strip's one-line summary: the work's own name when there is one
 *  thing, counts when there are several. Check-ins are counted apart —
 *  nothing is running for those. */
export function tasksTitle(tasks: BackgroundTask[]): string {
  const [only] = tasks;
  if (tasks.length === 1 && only) return only.label;
  const scheduled = tasks.filter((t) => t.kind === "scheduled").length;
  const running = tasks.length - scheduled;
  return [
    running ? `${running} running in the background` : "",
    scheduled ? `${scheduled} check-in${scheduled === 1 ? "" : "s"}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The time shown for a task: how long it has run, or when it's due. */
export function taskTime(task: BackgroundTask, now: number): string {
  if (task.kind !== "scheduled") return elapsed(now - task.startedAt);
  if (!task.nextAt) return "scheduled";
  const at = new Date(task.nextAt);
  const time = at.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  return at.toDateString() === new Date(now).toDateString()
    ? `at ${time}`
    : `${at.toLocaleDateString([], { weekday: "short" })} ${time}`;
}
