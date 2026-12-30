import { formatImageMarker, type GeneratedImage } from "./images";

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
  /** It ended, but waits for the others it was asked for with (or for the
   *  current reply to end) before the agent comes back about all of them. */
  outcome?: "ready" | "failed";
};

/** Live background work per session id (sessions with none are absent). */
export type BackgroundTasksBySession = Record<string, BackgroundTask[]>;

export type TaskOutcome = { label: string; status: string };

const VERBS = [
  ["completed", "finished"],
  ["failed", "failed"],
  ["stopped", "was stopped"],
] as const;

/** Why the agent came back: "“Crop scan” finished". Three or more are counted
 *  instead: "4 background tasks: 3 finished, 1 failed". */
export function outcomesLine(outcomes: TaskOutcome[]): string {
  if (outcomes.length < 3)
    return outcomes
      .map(({ label, status }) => {
        const [, verb] = VERBS.find(([s]) => s === status) ?? VERBS[2];
        return `“${label}” ${verb}`;
      })
      .join(", ");
  const counts = VERBS.flatMap(([status, verb]) => {
    const n = outcomes.filter((o) => o.status === status).length;
    return n ? [`${n} ${verb.replace("was ", "")}`] : [];
  });
  return counts.length === 1
    ? `${outcomes.length} background tasks ${counts[0]!.replace(/^\d+ /, "")}`
    : `${outcomes.length} background tasks: ${counts.join(", ")}`;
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

/** What Monad tells the agent when work it ran for it ends. The CLI words its
 *  own tasks' ends the same way, so transcripts replay both alike. The texts
 *  can quote a provider's error: without angle brackets they can't close a
 *  tag or forge one. */
export function taskNotification(n: {
  id: string;
  label: string;
  status: "completed" | "failed" | "stopped";
  result: string;
  images?: GeneratedImage[];
}): string {
  const plain = (text: string) => text.replace(/[<>]/g, "");
  return [
    "<task-notification>",
    `<task-id>${n.id}</task-id>`,
    `<status>${n.status}</status>`,
    `<summary>${plain(n.label)}</summary>`,
    `<result>${plain(n.result)}</result>`,
    ...(n.images?.length ? [formatImageMarker(n.images)] : []),
    "</task-notification>",
  ].join("\n");
}

/** A saved transcript's task-notification message → the same line the live
 *  chat showed. Null when the text isn't one. */
export function wakeFromTranscript(text: string): string | null {
  if (!text.trimStart().startsWith("<task-notification>")) return null;
  const outcomes = [...text.matchAll(NOTIFICATION)].map(([, xml]) => ({
    label: labelFromSummary(field(xml!, "summary")) || "Background task",
    status: field(xml!, "status"),
  }));
  return outcomes.length ? outcomesLine(outcomes) : null;
}
