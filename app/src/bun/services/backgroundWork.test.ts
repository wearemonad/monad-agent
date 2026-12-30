import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import type { BackgroundTask } from "../../shared/backgroundTasks";
import type { AgentStreamEvent, PermissionRequest } from "../../shared/ipc";
import type { AuthStrategy } from "../auth/AuthStrategy";
import { AgentService } from "./AgentService";
import { AgentSessions } from "./AgentSession";
import { fakeLiveSdk } from "./fakeLiveSdk";
import { PermissionBroker } from "./PermissionBroker";
import { withTempClaudeHome } from "./sessionFixtures";

// Work the agent leaves running when its reply ends (a background command, a
// subagent, a scheduled check-in): the thread shows it, the CLI process stays
// up for it, and the turn the agent takes when it ends reaches the thread.

const auth = {
  id: "subscription-cli",
  validate: () => {},
  sdkOptions: () => ({}),
} as unknown as AuthStrategy;
const IDLE = 10 * 60_000;

let home: ReturnType<typeof withTempClaudeHome>;
let events: AgentStreamEvent[];
let tasks: Record<string, BackgroundTask[]>;
let wakes: { runId: string; workspaceId: string; reason: string }[];
let lost: string[][];
let asked: PermissionRequest[];
let broker: PermissionBroker;
let sdk: ReturnType<typeof fakeLiveSdk>;
let agent: AgentService;
let rt: ManagedRuntime.ManagedRuntime<
  AgentSessions | TestClock.TestClock,
  never
>;

beforeEach(async () => {
  home = withTempClaudeHome();
  events = [];
  tasks = {};
  wakes = [];
  lost = [];
  asked = [];
  sdk = fakeLiveSdk();
  broker = new PermissionBroker((r) => asked.push(r));
  rt = ManagedRuntime.make(
    AgentSessions.layer.pipe(Layer.provideMerge(TestClock.layer())),
  );
  agent = new AgentService(
    (e) => events.push(e),
    broker,
    () => auth,
    () => ({}),
    () => false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      liveQuery: sdk.query,
      sessions: await rt.runPromise(Effect.service(AgentSessions)),
      onTasksChanged: (sessionId, list) => {
        tasks[sessionId] = list;
      },
      onWake: (w) => wakes.push(w),
      onWorkLost: (w) => lost.push(w.labels),
    },
  );
});
afterEach(async () => {
  await rt.dispose();
  home.restore();
});

const settle = () => Bun.sleep(5);
async function advance(ms: number) {
  await rt.runPromise(TestClock.adjust(ms));
  await settle();
}
const of = (runId: string) => events.filter((e) => e.runId === runId);
const texts = (runId: string) =>
  of(runId).flatMap((e) => (e.kind === "text" ? [e.text] : []));
const kinds = (runId: string) => of(runId).map((e) => e.kind);

async function send(prompt: string, runId: string, resumeSessionId?: string) {
  agent.startRun({
    workspaceId: "ws",
    workspacePath: home.workspace,
    prompt,
    runId,
    resumeSessionId,
  });
  await settle();
}

/** A thread whose first reply left "Crop scan" running. */
async function threadWithRunningTask() {
  await send("Check the crops", "t1");
  const cli = sdk.processes[0]!;
  cli.echoPromptIds = true;
  cli.init("s1");
  cli.tasks({ id: "scan", label: "Crop scan" });
  cli.say("The checks are running.");
  cli.result();
  await settle();
  return cli;
}

/** The turn the CLI takes on its own when a task ends. */
const wakeOrigin = { origin: { kind: "task-notification" } };

describe("the agent comes back", () => {
  test("when a background task ends, its own turn reaches the thread as a run", async () => {
    const cli = await threadWithRunningTask();
    cli.tasks();
    cli.taskEnded("scan");
    cli.init("s1");
    cli.say("All crops look right.");
    cli.result(wakeOrigin);
    await settle();

    expect(wakes).toEqual([
      {
        runId: expect.any(String),
        workspaceId: "ws",
        workspacePath: home.workspace,
        sessionId: "s1",
        reason: "“Crop scan” finished",
      },
    ] as never);
    const { runId } = wakes[0]!;
    expect(runId).not.toBe("t1");
    expect(of(runId)[0]).toMatchObject({
      kind: "run-started",
      sessionId: "s1",
      wake: "“Crop scan” finished",
    });
    expect(kinds(runId)).toEqual(["run-started", "text", "run-finished"]);
    expect(texts(runId)).toEqual(["All crops look right."]);
    expect(kinds("t1").pop()).toBe("run-finished");
  });

  test("tasks that end together make one run, not one per task", async () => {
    const cli = await threadWithRunningTask();
    cli.tasks({ id: "scan", label: "Crop scan" }, { id: "mix", label: "Mix" });
    cli.tasks();
    cli.taskEnded("scan");
    cli.taskEnded("mix", "failed");
    cli.result({ ...wakeOrigin, num_turns: 0, result: "" });
    cli.say("Scan is fine, the mix failed.");
    cli.result(wakeOrigin);
    await settle();
    expect(wakes.map((w) => w.reason)).toEqual([
      "“Crop scan” finished, “Mix” failed",
    ]);
  });
});

describe("the process stays up for running work", () => {
  test("no idle expiry while a task runs; the clock starts when it ends", async () => {
    const cli = await threadWithRunningTask();
    await advance(3 * IDLE);
    expect(cli.inputEnded).toBe(false);
    cli.tasks();
    await settle();
    await advance(IDLE - 1);
    expect(cli.inputEnded).toBe(false);
    await advance(1);
    expect(cli.inputEnded).toBe(true);
  });

  test("opening other threads, or its own, never costs it the process", async () => {
    const cli = await threadWithRunningTask();
    for (const id of ["s1", "s2", "s3", "s4", "s5"])
      agent.prewarm({
        workspaceId: "ws",
        workspacePath: home.workspace,
        resumeSessionId: id,
        // The picker is on another provider now.
        auth: { ...auth, id: "api-key" } as AuthStrategy,
      });
    await settle();
    expect(cli.inputEnded).toBe(false);
  });

  test("a live-update watcher is not work: it neither shows nor holds", async () => {
    await send("Hello", "t1");
    const cli = sdk.processes[0]!;
    cli.init("s1");
    cli.tasks({ id: "w", label: "Watcher", ambient: true });
    cli.result();
    await settle();
    expect(tasks.s1 ?? []).toEqual([]);
    await advance(IDLE);
    expect(cli.inputEnded).toBe(true);
  });
});

describe("sharing the thread with the user", () => {
  test("a message sent just as a task ends gets its own answer, not the task's", async () => {
    const cli = await threadWithRunningTask();
    // The CLI already queued its own turn when the user's message arrives.
    await send("Also check the audio", "t2", "s1");
    cli.tasks();
    cli.taskEnded("scan");
    cli.say("Crops are fine.");
    cli.result(wakeOrigin);
    await settle();
    expect(kinds("t2")).not.toContain("run-finished");
    cli.say("Audio is fine too.");
    cli.result();
    await settle();
    expect(texts("t2")).toEqual(["Crops are fine.", "Audio is fine too."]);
    expect(kinds("t2").pop()).toBe("run-finished");
    expect(wakes).toEqual([]);
  });

  test("a message sent while the agent is back at work waits for that turn", async () => {
    const cli = await threadWithRunningTask();
    cli.tasks();
    cli.taskEnded("scan");
    cli.say("Looking at the results…");
    await settle();
    await send("And the audio?", "t2", "s1");
    expect(cli.inputs).toEqual(["Check the crops"]);
    expect(agent.isTurnActive("t2")).toBe(true);

    cli.result(wakeOrigin);
    await settle();
    expect(cli.inputs).toEqual(["Check the crops", "And the audio?"]);
    cli.say("Audio is fine.");
    cli.result();
    await settle();
    expect(kinds("t2")).toEqual(["run-started", "text", "run-finished"]);
  });

  test("a waiting message can be stopped before it runs", async () => {
    const cli = await threadWithRunningTask();
    cli.taskEnded("scan");
    cli.say("Looking…");
    await settle();
    await send("Never mind", "t2", "s1");
    expect(agent.abortRun("t2")).toBe(true);
    cli.result(wakeOrigin);
    await settle();
    expect(of("t2")).toEqual([
      expect.objectContaining({ kind: "run-error", aborted: true }),
    ]);
    expect(cli.inputs).toEqual(["Check the crops"]);
  });
});

describe("the list the chat shows", () => {
  test("names, kinds and progress; a subagent's own commands stay under it", async () => {
    await send("Go", "t1");
    const cli = sdk.processes[0]!;
    cli.init("s1");
    cli.tasks(
      { id: "a", label: "Review the mix", task_type: "local_agent" },
      { id: "b", label: "ffmpeg", parent_task_id: "a" },
      { id: "c", label: "Render" },
    );
    await settle();
    expect(tasks.s1).toMatchObject([
      { id: "a", kind: "agent", label: "Review the mix" },
      { id: "c", kind: "command", label: "Render" },
    ]);
    expect(agent.backgroundTasks()).toEqual({ s1: tasks.s1! });
    cli.tasks();
    await settle();
    expect(tasks.s1).toEqual([]);
    expect(agent.backgroundTasks()).toEqual({});
  });

  test("stopping one task asks the CLI, and Stop on a turn spares the rest", async () => {
    const cli = await threadWithRunningTask();
    expect(cli.options?.perTaskStopAffordance).toBe(true);
    expect(await agent.stopBackgroundTask("s1", "scan")).toBe(true);
    expect(cli.stopped).toEqual(["scan"]);
    expect(await agent.stopBackgroundTask("s1", "nope")).toBe(false);
    expect(await agent.stopBackgroundTask("other", "scan")).toBe(false);
  });
});

describe("scheduled check-ins", () => {
  const cron = (id: string, prompt: string) => ({
    id,
    prompt,
    schedule: "6 13 * * *",
    recurring: false,
    next_fire_at: Date.now() + 60_000,
  });

  async function threadWithCheckIn() {
    await send("Watch the PR", "t1");
    const cli = sdk.processes[0]!;
    cli.echoPromptIds = true;
    cli.init("s1");
    await settle();
    await cli.stopHook([cron("c1", "Check PR #18")]);
    cli.result();
    await settle();
    return cli;
  }

  test("one shows in the list, holds the process, and comes back as a run", async () => {
    const cli = await threadWithCheckIn();
    expect(tasks.s1).toMatchObject([
      { id: "c1", kind: "scheduled", label: "Check PR #18" },
    ]);
    await advance(3 * IDLE);
    expect(cli.inputEnded).toBe(false);

    expect(await cli.promptHook("Check PR #18")).toBe("allowed");
    cli.say("Checks are green.");
    await settle();
    await cli.stopHook([]);
    cli.result();
    await settle();
    expect(wakes.map((w) => w.reason)).toEqual(["Scheduled check-in"]);
    expect(texts(wakes[0]!.runId)).toEqual(["Checks are green."]);
    expect(tasks.s1).toEqual([]);
  });

  test("a cancelled one disappears and never runs, but the user can still type its words", async () => {
    const cli = await threadWithCheckIn();
    expect(await agent.stopBackgroundTask("s1", "c1")).toBe(true);
    expect(tasks.s1).toEqual([]);
    expect(cli.stopped).toEqual([]);
    expect(await cli.promptHook("Check PR #18")).toBe("blocked");
    await send("Check PR #18", "t2", "s1");
    expect(await cli.promptHook("Check PR #18")).toBe("allowed");
    // The CLI still lists it at the end of that turn.
    await cli.stopHook([cron("c1", "Check PR #18")]);
    cli.result();
    await settle();
    expect(tasks.s1).toEqual([]);
    expect(await cli.promptHook("Check PR #18")).toBe("blocked");
    await advance(IDLE);
    expect(cli.inputEnded).toBe(true);
  });
});

describe("a background subagent", () => {
  test("its tool calls between turns join the next one; its own words don't", async () => {
    const cli = await threadWithRunningTask();
    cli.say("I am the subagent", "agent-call");
    cli.tool("g1", "mcp__images__generate_image", "agent-call");
    cli.toolResult(
      "g1",
      '<monad-images>[{"path":"/tmp/a.png","name":"a"}]</monad-images>',
      "agent-call",
    );
    await settle();
    expect(wakes).toEqual([]);
    cli.taskEnded("scan");
    cli.say("Here is the cover.");
    cli.result(wakeOrigin);
    await settle();
    const { runId } = wakes[0]!;
    expect(kinds(runId)).toEqual([
      "run-started",
      "image",
      "text",
      "run-finished",
    ]);
    expect(texts(runId)).toEqual(["Here is the cover."]);
  });

  test("its permission request names the thread, since no turn is running", async () => {
    const cli = await threadWithRunningTask();
    const answer = cli.options!.canUseTool!("Bash", { command: "ls" }, {
      signal: new AbortController().signal,
      toolUseID: "x",
      agentID: "scan",
    } as never);
    await settle();
    expect(asked).toMatchObject([{ sessionId: "s1", outlivesRun: true }]);
    broker.respond(asked[0]!.requestId, true);
    expect(await answer).toMatchObject({ behavior: "allow" });
  });
});

describe("when the process goes", () => {
  test("a crash clears the list and says what was lost", async () => {
    const cli = await threadWithRunningTask();
    cli.crash();
    await settle();
    expect(tasks.s1).toEqual([]);
    expect(lost).toEqual([["Crop scan"]]);
  });

  test("deleting the thread stops its work without a word", async () => {
    const cli = await threadWithRunningTask();
    agent.closeSessions({ workspaceId: "ws", sessionId: "s1" });
    await settle();
    expect(cli.inputEnded).toBe(true);
    expect(tasks.s1).toEqual([]);
    expect(lost).toEqual([]);
  });
});
