import { afterEach, beforeEach, expect, test } from "bun:test";
import type { AuthStrategy } from "../auth/AuthStrategy";
import type { PermissionRequest } from "../../shared/ipc";
import { AgentService } from "./AgentService";
import { fakeLiveSdk } from "./fakeLiveSdk";
import { PermissionBroker } from "./PermissionBroker";
import { withTempClaudeHome } from "./sessionFixtures";

// "Always allow in this workspace", from the click to the next tool call:
// the grant must hold for every tool the card offers it on, including calls
// that were already waiting when the user clicked.

const CREATE_EVENT = "mcp__google__calendar_create_event";

const auth = {
  id: "subscription-cli",
  validate: () => {},
  sdkOptions: () => ({}),
} as unknown as AuthStrategy;

let home: ReturnType<typeof withTempClaudeHome>;
let sdk: ReturnType<typeof fakeLiveSdk>;
let broker: PermissionBroker;
let asked: PermissionRequest[];
let granted: Set<string>;

beforeEach(async () => {
  home = withTempClaudeHome();
  sdk = fakeLiveSdk();
  asked = [];
  granted = new Set();
  broker = new PermissionBroker((r) => asked.push(r));
  const agent = new AgentService(
    () => {},
    broker,
    () => auth,
    () => ({}),
    (workspaceId, tool) => granted.has(`${workspaceId}:${tool}`),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { liveQuery: sdk.query },
  );
  for (const ws of ["ws", "other"])
    agent.startRun({
      workspaceId: ws,
      workspacePath: ws === "ws" ? home.workspace : `${home.workspace}-2`,
      prompt: "Plan the week",
      runId: ws,
    });
  await Bun.sleep(5);
});
afterEach(() => home.restore());

const call = (tool: string, input: Record<string, unknown>, process = 0) =>
  sdk.processes[process]!.options!.canUseTool!(tool, input, {
    signal: new AbortController().signal,
    toolUseID: "x",
  } as never);

test("creating calendar events stops asking once the user always-allowed it", async () => {
  granted.add(`ws:${CREATE_EVENT}`);
  expect(
    await call(CREATE_EVENT, { summary: "Standup", attendees: ["a@b.test"] }),
  ).toMatchObject({ behavior: "allow" });
  expect(asked).toEqual([]);
});

test("always-allow also answers the same tool's calls already waiting, in that workspace only", async () => {
  const first = call(CREATE_EVENT, { summary: "Mon" });
  const second = call(CREATE_EVENT, { summary: "Tue" });
  const bash = call("Bash", { command: "ls" });
  const elsewhere = call(CREATE_EVENT, { summary: "Wed" }, 1);
  await Bun.sleep(5);
  expect(asked.length).toBe(4);

  granted.add(`ws:${CREATE_EVENT}`);
  broker.respond(asked[0]!.requestId, true);
  expect(broker.settleGranted()).toEqual([asked[1]!.requestId]);

  expect(await first).toMatchObject({ behavior: "allow" });
  expect(await second).toMatchObject({ behavior: "allow" });
  expect(broker.toolNameOf(asked[2]!.requestId)).toBe("Bash");
  expect(broker.toolNameOf(asked[3]!.requestId)).toBe(CREATE_EVENT);
  broker.respond(asked[2]!.requestId, false);
  broker.respond(asked[3]!.requestId, false);
  await Promise.all([bash, elsewhere]);
});

test("a file outside the workspace keeps asking, and its card says a grant won't stick", async () => {
  granted.add("ws:Read");
  const outside = call("Read", { file_path: "/etc/hosts" });
  const event = call(CREATE_EVENT, { summary: "Mon" });
  await Bun.sleep(5);
  expect(asked.map((r) => [r.toolName, r.canAlwaysAllow])).toEqual([
    ["Read", false],
    [CREATE_EVENT, true],
  ]);
  expect(broker.settleGranted()).toEqual([]);
  for (const r of asked) broker.respond(r.requestId, false);
  await Promise.all([outside, event]);
});
