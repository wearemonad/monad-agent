import { expect, test } from "bun:test";
import type { BackgroundTask } from "../../shared/backgroundTasks";
import { elapsed, tasksTitle, taskTime } from "./backgroundTasks";

const task = (extra: Partial<BackgroundTask> = {}): BackgroundTask => ({
  id: "a",
  kind: "command",
  label: "Crop scan",
  startedAt: 0,
  ...extra,
});
const checkIn = task({ id: "c", kind: "scheduled", label: "Check PR #18" });

test("elapsed time stays short", () => {
  expect([0, 59_000, 60_000, 3_600_000, 3_900_000, -5].map(elapsed)).toEqual([
    "0s",
    "59s",
    "1m",
    "1h",
    "1h 5m",
    "0s",
  ]);
});

test("one task goes by its name, several by their number", () => {
  expect(tasksTitle([task()])).toBe("Crop scan");
  expect(tasksTitle([task(), task({ id: "b" })])).toBe(
    "2 running in the background",
  );
  expect(tasksTitle([task(), checkIn])).toBe(
    "1 running in the background · 1 check-in",
  );
  expect(
    tasksTitle([task(), task({ id: "b", outcome: "ready" }), checkIn]),
  ).toBe("1 running in the background · 1 ready · 1 check-in");
  expect(tasksTitle([task(), task({ id: "b", outcome: "failed" })])).toBe(
    "1 running in the background · 1 failed",
  );
  expect(tasksTitle([checkIn, { ...checkIn, id: "d" }])).toBe("2 check-ins");
});

test("a check-in shows when it is due, not how long it has waited", () => {
  const now = new Date(2026, 11, 30, 13, 0).getTime();
  const nextAt = new Date(2026, 11, 30, 14, 5).getTime();
  expect(taskTime({ ...checkIn, nextAt }, now)).toMatch(/^at .*05/);
  expect(taskTime({ ...checkIn, nextAt: nextAt + 86_400_000 }, now)).toMatch(
    /^Thu .*05/,
  );
  expect(taskTime(task(), 61_000)).toBe("1m");
  expect(taskTime(task({ outcome: "ready" }), 61_000)).toBe("Ready");
  expect(taskTime(task({ outcome: "failed" }), 61_000)).toBe("Failed");
});
