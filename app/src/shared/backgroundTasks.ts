/** Work an agent left running when its reply ended. The chat shows it above
 *  the composer; when it ends the agent takes a turn of its own (a "wake"). */

export type BackgroundTaskKind =
  "command" | "agent" | "workflow" | "tool" | "scheduled";

export type BackgroundTask = {
  id: string;
  kind: BackgroundTaskKind;
  /** What the agent called it ("Crop scan"). */
  label: string;
  /** Epoch ms. */
  startedAt: number;
  /** Latest one-line progress, when the task reports any. */
  progress?: string;
  /** Scheduled check-ins: when the next one fires (epoch ms). */
  nextAt?: number;
};

/** Live background work per session id (sessions with none are absent). */
export type BackgroundTasksBySession = Record<string, BackgroundTask[]>;

/** "“Crop scan” finished" — why the agent came back, for one ended task. */
export function taskOutcome(label: string, status: string): string {
  const verb =
    status === "completed"
      ? "finished"
      : status === "failed"
        ? "failed"
        : "was stopped";
  return `“${label}” ${verb}`;
}

const NOTIFICATION = /<task-notification>([\s\S]*?)<\/task-notification>/g;
const field = (xml: string, name: string) =>
  new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)?.[1]?.trim() ?? "";

/** The task's name out of the CLI's summary line ("Background command "Crop
 *  scan" completed (exit code 0)"), else the summary's first line. */
export function labelFromSummary(summary: string): string {
  const quoted = /^[A-Z][\w ]* "(.+)" /.exec(summary)?.[1];
  const line = quoted ?? summary.split("\n")[0]!.trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/** A saved transcript's task-notification message → the same line the live
 *  chat showed. Null when the text isn't one. */
export function wakeFromTranscript(text: string): string | null {
  if (!text.trimStart().startsWith("<task-notification>")) return null;
  const outcomes = [...text.matchAll(NOTIFICATION)].map(([, xml]) =>
    taskOutcome(
      labelFromSummary(field(xml!, "summary")) || "Background task",
      field(xml!, "status"),
    ),
  );
  return outcomes.length ? outcomes.join(", ") : null;
}
