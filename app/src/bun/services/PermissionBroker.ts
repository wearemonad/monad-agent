import { randomUUID } from "node:crypto";
import { Deferred, Effect } from "effect";
import type { PermissionRequest } from "../../shared/ipc";

type Pending = {
  /** The user's answer; completed once — by a click, the timeout, or a
   *  run-wide denial, whichever comes first. */
  answer: Deferred.Deferred<boolean>;
  runId: string;
  toolName: string;
  /** The workspace that OWNS this request — the run's workspace, captured at
   *  ask() time. "Always allow" must persist the grant here, not to whatever
   *  workspace happens to be active when the user clicks (they may have
   *  switched while the run kept prompting). */
  workspaceId: string;
  /** Whether the workspace's always-allow rules cover this very call by now
   *  (see settleGranted). */
  isGranted: () => boolean;
  outlivesRun: boolean;
};

const TIMEOUT_MS = 5 * 60 * 1000; // agent subprocess is blocked while waiting

/** Correlates SDK canUseTool callbacks with approve/deny answers from the UI. */
export class PermissionBroker {
  private pending = new Map<string, Pending>();

  constructor(
    private push: (req: PermissionRequest) => void,
    private opts: {
      /** Runs the wait (the app runtime: its logger and clock). */
      run?: (effect: Effect.Effect<boolean>) => Promise<boolean>;
      /** A request ended without the user's answer (timed out, or whoever
       *  asked is gone): its card must go. */
      onDropped?: (requestId: string) => void;
    } = {},
  ) {}

  /** Called from the SDK's canUseTool. Resolves when the user answers;
   *  denied after five minutes unanswered, or if the wait is cut short. */
  ask(
    runId: string,
    toolName: string,
    input: unknown,
    workspaceId: string,
    details: {
      /** False when an always-allow rule can't cover this call (a file
       *  outside the workspace): the card doesn't offer one. */
      canAlwaysAllow?: boolean;
      isGranted?: () => boolean;
      /** See PermissionRequest. */
      sessionId?: string;
      outlivesRun?: boolean;
      /** Aborted when the caller no longer needs the answer. */
      signal?: AbortSignal;
    } = {},
  ): Promise<boolean> {
    const requestId = randomUUID();
    const answer = Deferred.makeUnsafe<boolean>();
    this.pending.set(requestId, {
      answer,
      runId,
      toolName,
      workspaceId,
      isGranted: details.isGranted ?? (() => false),
      outlivesRun: details.outlivesRun ?? false,
    });
    this.push({
      requestId,
      runId,
      toolName,
      inputSummary: summarize(toolName, input),
      input,
      canAlwaysAllow: details.canAlwaysAllow ?? true,
      ...(details.sessionId ? { sessionId: details.sessionId } : {}),
      ...(details.outlivesRun ? { outlivesRun: true } : {}),
    });
    const withdraw = () => this.drop(requestId);
    details.signal?.addEventListener("abort", withdraw, { once: true });
    const wait = Deferred.await(answer).pipe(
      Effect.timeoutOrElse({
        duration: TIMEOUT_MS,
        orElse: () =>
          Effect.sync(() => {
            this.drop(requestId);
            return false;
          }),
      }),
      Effect.ensuring(
        Effect.sync(() => {
          details.signal?.removeEventListener("abort", withdraw);
          this.pending.delete(requestId);
        }),
      ),
    );
    const run = this.opts.run ?? ((e) => Effect.runPromise(e));
    return run(wait).catch(() => false);
  }

  /** Tool name of a still-pending request (for "always allow" persistence). */
  toolNameOf(requestId: string): string | undefined {
    return this.pending.get(requestId)?.toolName;
  }

  /** Owning workspace of a still-pending request (for "always allow"). */
  workspaceIdOf(requestId: string): string | undefined {
    return this.pending.get(requestId)?.workspaceId;
  }

  respond(requestId: string, allow: boolean): boolean {
    return this.settle(requestId, allow);
  }

  /** The always-allow rules changed: allow every waiting call they cover now.
   *  The agent often fires a batch of calls at once, and each has its own
   *  card — one "Always allow" click has to answer all of them. Returns the
   *  settled request ids, so the UI can drop their cards. */
  settleGranted(): string[] {
    const settled: string[] = [];
    for (const [id, p] of this.pending) {
      if (p.isGranted() && this.settle(id, true)) settled.push(id);
    }
    return settled;
  }

  /** Deny everything outstanding for a run (abort/quit) so the SDK never
   *  hangs. Stopping a turn spares its background subagents, and with
   *  `spareOutliving` the requests they still wait on. */
  denyAllForRun(
    runId: string,
    { spareOutliving = false }: { spareOutliving?: boolean } = {},
  ): void {
    for (const [id, p] of this.pending) {
      if (p.runId === runId && !(spareOutliving && p.outlivesRun))
        this.drop(id);
    }
  }

  /** Deny a request nobody answered. */
  private drop(requestId: string): void {
    if (this.settle(requestId, false)) this.opts.onDropped?.(requestId);
  }

  private settle(requestId: string, allow: boolean): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    this.pending.delete(requestId);
    return Deferred.doneUnsafe(p.answer, Effect.succeed(allow));
  }
}

export function summarize(toolName: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const first = (...keys: string[]) => {
    for (const k of keys)
      if (typeof i[k] === "string" && i[k]) return i[k] as string;
    return "";
  };
  // The files an image tool would use, all of them: they are what the user is
  // asked about, and a reference goes to the image provider.
  for (const files of [i.reference_images, i.paths])
    if (Array.isArray(files) && files.length)
      return `${toolName}: ${redactSecrets(files.join("\n"))}`;
  // Never dump raw input values: this string is shown in permission cards AND
  // written verbatim to the workspace's shareable .monad/activity.jsonl, and
  // arbitrary tool inputs can carry credentials. Unknown-shaped inputs are
  // summarized by their key names only.
  const detail =
    first(
      "command",
      "file_path",
      "path",
      "pattern",
      "url",
      "query",
      "prompt",
    ) || `(${Object.keys(i).slice(0, 8).join(", ") || "no input"})`;
  return `${toolName}: ${redactSecrets(String(detail)).slice(0, 200)}`;
}

/** Mask common credential shapes (API keys, tokens, JWTs) in a display string.
 *  Belt-and-braces for the known-key paths above — e.g. a Bash command line
 *  that embeds a key, or a URL with a bearer token. */
export function redactSecrets(s: string): string {
  return s
    .replace(/\bsk-(ant-)?[A-Za-z0-9_-]{8,}/g, "sk-…redacted")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, "gh…redacted")
    .replace(/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, "xox…redacted")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "AKIA…redacted")
    .replace(
      /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
      "jwt…redacted",
    )
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, "$1…redacted");
}
