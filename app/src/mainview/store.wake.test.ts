import { beforeEach, describe, expect, test } from "bun:test";
import type { AgentStreamEvent, PermissionRequest } from "../shared/ipc";

if (!(globalThis as any).localStorage) {
  const mem = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  };
}

const { useStore, activeThread, permissionsFor } = await import("./store");

// The agent coming back by itself: bun starts a run the webview never asked
// for, and it has to find its thread by session.

const initial = useStore.getInitialState();
beforeEach(() => useStore.setState(initial, true));

const store = () => useStore.getState();
const apply = (...events: AgentStreamEvent[]) => store().applyEvents(events);
const started = (
  runId: string,
  sessionId: string,
  wake?: string,
): AgentStreamEvent => ({ kind: "run-started", runId, sessionId, wake });
const finished = (runId: string, sessionId: string): AgentStreamEvent => ({
  kind: "run-finished",
  runId,
  sessionId,
  numTurns: 1,
});

/** A thread on screen whose first run has finished. */
function thread(sessionId: string, runId = `${sessionId}-1`) {
  store().registerRun(runId);
  store().setRun("running", runId);
  apply(started(runId, sessionId), finished(runId, sessionId));
}
const byId = (sessionId: string) =>
  Object.values(store().threads).find((t) => t.resumeSessionId === sessionId);

describe("the agent comes back", () => {
  test("in the thread on screen: a note says why, then it streams like any run", () => {
    thread("s1");
    apply(started("w1", "s1", "“Crop scan” finished"));
    expect(activeThread(store())).toMatchObject({
      runState: "running",
      activeRunId: "w1",
    });
    expect(store().runningSessions).toEqual({ s1: "w1" });
    apply({ kind: "text", runId: "w1", text: "All good." });
    apply(finished("w1", "s1"));
    expect(activeThread(store()).items).toEqual([
      { type: "wake", text: "“Crop scan” finished" },
      { type: "assistant", text: "All good." },
    ]);
    expect(activeThread(store()).runState).toBe("idle");
    expect(store().unreadSessions).toEqual([]);
  });

  test("in another thread: it streams there and leaves an unread dot", () => {
    thread("s1");
    store().newChat();
    apply(
      started("w1", "s1", "“Mix” finished"),
      { kind: "text", runId: "w1", text: "Mixed." },
      finished("w1", "s1"),
    );
    expect(activeThread(store()).items).toEqual([]);
    expect(byId("s1")!.items.map((i) => i.type)).toEqual(["wake", "assistant"]);
    expect(store().unreadSessions).toEqual(["s1"]);
  });

  test("in a thread not in memory: the sidebar still shows it work and end", () => {
    apply(started("w1", "gone", "“Mix” finished"));
    expect(store().runningSessions).toEqual({ gone: "w1" });
    apply(finished("w1", "gone"));
    expect(store().runningSessions).toEqual({});
    expect(store().unreadSessions).toEqual(["gone"]);
    expect(byId("gone")).toBeUndefined();
  });

  test("opening that thread mid-run joins the run, and reloads it from disk at the end", () => {
    apply(started("w1", "gone", "“Mix” finished"));
    store().startThreadLoad("gone");
    apply({ kind: "text-delta", runId: "w1", text: "Mix" });
    store().openHistory("gone", [{ type: "user", text: "Mix it" }]);
    expect(activeThread(store())).toMatchObject({
      runState: "running",
      activeRunId: "w1",
      streamingText: "Mix",
    });
    expect(apply(finished("w1", "gone"))).toEqual(["gone"]);
    expect(activeThread(store()).runState).toBe("idle");
  });

  test("a message sent at that very moment keeps the thread running until its own answer", () => {
    thread("s1");
    store().registerRun("t2");
    store().setRun("running", "t2");
    apply(started("w1", "s1", "“Mix” finished"), finished("w1", "s1"));
    apply(started("t2", "s1"));
    expect(activeThread(store())).toMatchObject({
      runState: "running",
      activeRunId: "t2",
    });
    apply(finished("t2", "s1"));
    expect(activeThread(store()).runState).toBe("idle");
  });
});

describe("an image that is ready before the agent comes back", () => {
  const image = (runId: string, sessionId?: string): AgentStreamEvent => ({
    kind: "image",
    runId,
    sessionId,
    path: "/i/fox.png",
    name: "fox.png",
  });
  const shown = () =>
    (byId("s1")?.items ?? []).filter((i) => i.type === "image").length;

  test("shows in its thread with no run on, and only once", () => {
    thread("s1");
    store().newChat();
    apply(image("job-1", "s1"));
    expect(shown()).toBe(1);
    expect(activeThread(store()).items).toEqual([]);
    apply(started("w1", "s1", "“Image: a fox” finished"), image("w1"));
    expect(shown()).toBe(1);
  });

  test("in a thread not in memory it waits for the agent's own turn", () => {
    apply(image("job-1", "gone"));
    expect(byId("gone")).toBeUndefined();
  });
});

describe("a background subagent's permission request", () => {
  const ask = (runId: string, extra: Partial<PermissionRequest> = {}) =>
    store().enqueuePermission({
      requestId: `p-${runId}`,
      runId,
      toolName: "Bash",
      inputSummary: "ls",
      input: {},
      canAlwaysAllow: true,
      ...extra,
    });

  test("stays up when its run ends and shows in its own thread only", () => {
    store().registerRun("t1");
    store().setRun("running", "t1");
    apply(started("t1", "s1"));
    ask("t1", { sessionId: "s1", outlivesRun: true });
    apply(finished("t1", "s1"));
    expect(permissionsFor(store(), store().activeThreadId).length).toBe(1);
    store().newChat();
    expect(permissionsFor(store(), store().activeThreadId)).toEqual([]);
  });

  test("stays when the user stops the run: the subagent goes on", () => {
    store().registerRun("t1");
    apply(started("t1", "s1"));
    ask("t1", { sessionId: "s1", outlivesRun: true });
    ask("t1");
    apply({ kind: "run-error", runId: "t1", error: "Stopped", aborted: true });
    expect(store().permissionQueue.map((r) => r.outlivesRun)).toEqual([true]);
    store().setBackgroundTasks("s1", []);
    expect(store().permissionQueue).toEqual([]);
  });
});

describe("the background work list", () => {
  test("each push replaces a session's list; an empty one clears it", () => {
    const task = {
      id: "a",
      kind: "command" as const,
      label: "Mix",
      startedAt: 1,
    };
    store().setBackgroundTasks("s1", [task]);
    store().setBackgroundTasks("s2", [task]);
    expect(Object.keys(store().backgroundTasks)).toEqual(["s1", "s2"]);
    store().setBackgroundTasks("s1", []);
    expect(Object.keys(store().backgroundTasks)).toEqual(["s2"]);
  });
});
