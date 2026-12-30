import type {
  Options,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { fakeStream } from "./fakeSdkStream";
import type { LiveQueryFactory } from "./sdkQuery";

/** Test helper (like fakeSdkStream): fake warm CLI processes for driving
 *  live (interactive) sessions without a CLI. Each query() call spawns one
 *  process that reads the session's input stream like the real SDK does:
 *  it records each user message, and exits when the input ends. Aborting
 *  the process (the SDK's hard kill) fails its stream. */
export function fakeLiveSdk() {
  const processes: FakeProcess[] = [];
  const query: LiveQueryFactory = ({ prompt, options }) => {
    const p = fakeProcess(prompt, options);
    processes.push(p);
    return p.query;
  };
  return { query, processes };
}

export type FakeProcess = ReturnType<typeof fakeProcess>;

function fakeProcess(
  prompt: AsyncIterable<SDKUserMessage>,
  options: Options | undefined,
) {
  const out = fakeStream<SDKMessage>();
  const signal = options?.abortController?.signal as AbortSignal;
  const p = {
    options,
    /** User messages the CLI received, in order. */
    inputs: [] as string[],
    /** Messages added to the transcript without asking for a reply. */
    quiet: [] as string[],
    /** The session closed its input (graceful exit). */
    inputEnded: false,
    /** A wedged CLI: keeps running after its input closes, until killed. */
    lingers: false,
    models: [] as (string | undefined)[],
    flags: [] as unknown[],
    /** Background tasks the host asked the CLI to stop. */
    stopped: [] as string[],
    /** Echo the uuid of the user message a turn answers on its result, like
     *  current CLIs do. */
    echoPromptIds: false,
    /** The last message is still queued behind the CLI's own turn: an
     *  interrupt reports it, and it would run afterwards. */
    stillQueued: false,
    promptIds: [] as (string | undefined)[],
    interrupts: 0,
    /** What interrupt() does: the CLI settles the turn with a result, or
     *  never answers, or the control request fails. */
    onInterrupt: "settle" as "settle" | "hang" | "reject",
    sessionId: "",
    get killed() {
      return signal?.aborted ?? false;
    },
    init(sessionId: string, model = "claude-sonnet-5-5") {
      p.sessionId = sessionId;
      out.push({
        type: "system",
        subtype: "init",
        session_id: sessionId,
        model,
      } as unknown as SDKMessage);
    },
    /** The live set of background tasks changed (the CLI's level signal). */
    tasks(...tasks: { id: string; label: string; [extra: string]: unknown }[]) {
      out.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: tasks.map(({ id, label, ...extra }) => ({
          task_id: id,
          task_type: "local_bash",
          description: label,
          ...extra,
        })),
      } as unknown as SDKMessage);
    },
    /** A background task ended; the CLI follows up with a turn of its own. */
    taskEnded(id: string, status = "completed", summary = "") {
      out.push({
        type: "system",
        subtype: "task_notification",
        task_id: id,
        status,
        summary,
        output_file: "",
      } as unknown as SDKMessage);
    },
    /** The Stop hook, which runs as a turn ends: what is scheduled to wake
     *  this session later. */
    async stopHook(crons: Record<string, unknown>[]) {
      for (const m of options?.hooks?.Stop ?? [])
        for (const hook of m.hooks)
          await hook(
            { hook_event_name: "Stop", session_crons: crons } as never,
            undefined,
            { signal: new AbortController().signal },
          );
    },
    /** A prompt about to run (typed, or a scheduled one firing). Like CLI
     *  2.1.358, the hook isn't told which: `source` is left out. */
    async promptHook(prompt: string) {
      for (const m of options?.hooks?.UserPromptSubmit ?? [])
        for (const hook of m.hooks) {
          const res = await hook(
            { hook_event_name: "UserPromptSubmit", prompt } as never,
            undefined,
            { signal: new AbortController().signal },
          );
          if ("decision" in res && res.decision === "block") return "blocked";
        }
      return "allowed";
    },
    /** A tool call of the main agent, or of a subagent (its Agent call's
     *  id as `parent`). */
    tool(id: string, name: string, parent: string | null = null) {
      out.push({
        type: "assistant",
        parent_tool_use_id: parent,
        message: {
          id: `m-${Math.random()}`,
          role: "assistant",
          content: [{ type: "tool_use", id, name, input: { prompt: "x" } }],
        },
      } as unknown as SDKMessage);
    },
    toolResult(id: string, content: unknown, parent: string | null = null) {
      out.push({
        type: "user",
        parent_tool_use_id: parent,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: id, content }],
        },
      } as unknown as SDKMessage);
    },
    say(text: string, parent: string | null = null) {
      out.push({
        type: "assistant",
        parent_tool_use_id: parent,
        message: {
          id: `m-${Math.random()}`,
          role: "assistant",
          content: [{ type: "text", text }],
        },
      } as unknown as SDKMessage);
    },
    /** A streamed text delta (includePartialMessages). */
    delta(text: string) {
      out.push({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          delta: { type: "text_delta", text },
        },
      } as unknown as SDKMessage);
    },
    result(extra: Record<string, unknown> = {}) {
      out.push({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Done.",
        session_id: p.sessionId,
        num_turns: 1,
        ...(p.echoPromptIds && !extra.origin
          ? { user_message_uuids: [p.promptIds[p.promptIds.length - 1]] }
          : {}),
        ...extra,
      } as unknown as SDKMessage);
    },
    crash(error: unknown = new Error("CLI exited with code 1")) {
      out.fail(error);
    },
    /** The CLI exits on its own with status 0, mid-whatever. */
    exit() {
      out.end();
    },
    query: undefined as unknown as ReturnType<LiveQueryFactory>,
  };
  signal?.addEventListener(
    "abort",
    () => out.fail(Object.assign(new Error("aborted"), { name: "AbortError" })),
    { once: true },
  );
  // Like the SDK's stdin pump: read the input stream as it arrives.
  void (async () => {
    for await (const m of prompt) {
      const c = m.message.content;
      const text = typeof c === "string" ? c : JSON.stringify(c);
      if (m.shouldQuery === false) {
        p.quiet.push(text);
        continue;
      }
      p.inputs.push(text);
      p.promptIds.push(m.uuid);
    }
    p.inputEnded = true;
    if (!p.lingers) out.end();
  })();
  const stream = out.open(signal);
  p.query = {
    [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
    interrupt: async () => {
      p.interrupts++;
      if (p.onInterrupt === "reject") throw new Error("control request failed");
      if (p.onInterrupt === "hang") return new Promise<never>(() => {});
      if (p.onInterrupt === "settle")
        p.result({ subtype: "error_during_execution", is_error: true });
      const last = p.promptIds[p.promptIds.length - 1];
      return { still_queued: p.stillQueued && last ? [last] : [] };
    },
    setModel: async (model?: string) => {
      p.models.push(model);
    },
    applyFlagSettings: async (settings: unknown) => {
      p.flags.push(settings);
    },
    stopTask: async (taskId: string) => {
      p.stopped.push(taskId);
    },
  } as ReturnType<LiveQueryFactory>;
  return p;
}
