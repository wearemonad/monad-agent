import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { taskNotification } from "../../shared/backgroundTasks";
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

test("images made in the background replay after the note, all of them", async () => {
  const done = (id: string, label: string, name: string) =>
    taskNotification({
      id,
      label,
      status: "completed",
      result: "Generated.",
      images: [{ path: `/i/${name}`, name }],
    });
  const { sid } = thread([
    "Draw a fox and an owl",
    "On it.",
    `${done("1", "Image: a fox", "fox.png")}\n${done("2", "Image: an owl", "owl.png")}`,
    "Here they are.",
  ]);
  const { items } = await new SessionStore().history(home.workspace, sid);
  expect(items.slice(2)).toEqual([
    { type: "wake", text: "“Image: a fox” finished, “Image: an owl” finished" },
    { type: "image", path: "/i/fox.png", name: "fox.png" },
    { type: "image", path: "/i/owl.png", name: "owl.png" },
    { type: "assistant", text: "Here they are." },
  ]);
});

test("three or more ends are counted, not listed", async () => {
  const note = (label: string) =>
    taskNotification({ id: label, label, status: "completed", result: "" });
  const { sid } = thread([
    "Go",
    "On it.",
    ["a", "b", "c"].map(note).join("\n"),
  ]);
  const { items } = await new SessionStore().history(home.workspace, sid);
  expect(items[2]).toEqual({
    type: "wake",
    text: "3 background tasks finished",
  });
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
