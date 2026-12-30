import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { condenseLastExchange } from "./memoryCapture";
import { SessionStore } from "./SessionStore";
import {
  aiTitleLine,
  assistantLine,
  userLine,
  withTempClaudeHome,
  writeSession,
} from "./sessionFixtures";

// A reopened thread shows why the agent came back, in the same words as live.
// The notification texts are verbatim from CLI 2.1.358 session files.

let home: ReturnType<typeof withTempClaudeHome>;
beforeEach(() => {
  home = withTempClaudeHome();
});
afterEach(() => home.restore());

const notification = (summary: string, status = "completed") =>
  `<task-notification>\n<task-id>bkun1khwg</task-id>\n<tool-use-id>toolu_013</tool-use-id>\n<output-file>/tmp/tasks/bkun1khwg.output</output-file>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`;

function thread(messages: string[]) {
  const sid = randomUUID();
  let parent: string | null = null;
  const lines = messages.map((text, i) => {
    const line: Record<string, unknown> =
      i % 2
        ? assistantLine(sid, home.workspace, text)
        : userLine(sid, home.workspace, text);
    line.parentUuid = parent;
    parent = line.uuid as string;
    return line;
  });
  writeSession(home.workspace, sid, [...lines, aiTitleLine(sid, "Crops")]);
  return { sid, jsonl: lines.map((l) => JSON.stringify(l)).join("\n") };
}

test("a task notification replays as the reason the agent came back", async () => {
  const { sid } = thread([
    "Check the crops",
    "The checks are running.",
    notification('Background command "Crop scan" completed (exit code 0)'),
    "All crops look right.",
    notification("Review the mix\nLong report…", "failed"),
    "The review failed.",
  ]);
  const { items } = await new SessionStore().history(home.workspace, sid);
  expect(items).toEqual([
    { type: "user", text: "Check the crops" },
    { type: "assistant", text: "The checks are running." },
    { type: "wake", text: "“Crop scan” finished" },
    { type: "assistant", text: "All crops look right." },
    { type: "wake", text: "“Review the mix” failed" },
    { type: "assistant", text: "The review failed." },
  ]);
});

test("the memory log never records a notification as something the user asked", () => {
  const { jsonl } = thread([
    "Check the crops",
    "The checks are running.",
    notification('Background command "Crop scan" completed (exit code 0)'),
    "All crops look right.",
  ]);
  const body = condenseLastExchange(jsonl, "2026-12-30")!.body;
  expect(body).not.toContain("task-notification");
  expect(body).toContain("All crops look right.");
});
