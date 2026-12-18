import assert from "node:assert/strict";
import { test } from "node:test";
import {
  IDLE_PROGRESS,
  isPending,
  progressEnqueued,
  progressFinished,
  progressStarted,
  progressStatusLabel,
  rowAnalysisState,
} from "./analysis-progress";

test("enqueue adds to the queue and total", () => {
  const progress = progressEnqueued(progressEnqueued(IDLE_PROGRESS, "a"), "b");
  assert.deepEqual(progress.queued, ["a", "b"]);
  assert.equal(progress.total, 2);
  assert.equal(isPending(progress, "a"), true);
  assert.deepEqual(IDLE_PROGRESS.queued, []);
});

test("enqueue of a patent already queued is ignored", () => {
  const twice = progressEnqueued(progressEnqueued(IDLE_PROGRESS, "b"), "b");
  assert.deepEqual(twice.queued, ["b"]);
  assert.equal(twice.total, 1);
});

test("a patent re-requested while it runs (e.g., its claims changed) runs once more", () => {
  const running = progressStarted(progressEnqueued(IDLE_PROGRESS, "a"), "a");
  const again = progressEnqueued(running, "a");
  assert.deepEqual(again.queued, ["a"]);
  assert.equal(again.total, 2);
  assert.equal(rowAnalysisState(again, "a"), "analyzing");
  // The first run finishes; the second is still waiting, so the line does not reset.
  const afterFirst = progressFinished(again, "a");
  assert.equal(afterFirst.completed, 1);
  assert.equal(rowAnalysisState(afterFirst, "a"), "queued");
  const drained = progressFinished(progressStarted(afterFirst, "a"), "a");
  assert.deepEqual(drained, IDLE_PROGRESS);
});

test("started moves a patent from queued to active", () => {
  const progress = progressStarted(progressEnqueued(progressEnqueued(IDLE_PROGRESS, "a"), "b"), "a");
  assert.equal(progress.active, "a");
  assert.deepEqual(progress.queued, ["b"]);
  assert.equal(rowAnalysisState(progress, "a"), "analyzing");
  assert.equal(rowAnalysisState(progress, "b"), "queued");
  assert.equal(rowAnalysisState(progress, "unknown"), "idle");
});

test("finished advances even without results and clears active", () => {
  const started = progressStarted(progressEnqueued(progressEnqueued(IDLE_PROGRESS, "a"), "b"), "a");
  const progress = progressFinished(started, "a");
  assert.equal(progress.active, null);
  assert.equal(progress.completed, 1);
  assert.equal(progress.total, 2);
  assert.equal(rowAnalysisState(progress, "a"), "idle");
});

test("enqueue during a run grows total and keeps completed", () => {
  const afterA = progressFinished(progressStarted(progressEnqueued(progressEnqueued(IDLE_PROGRESS, "a"), "b"), "a"), "a");
  const progress = progressEnqueued(afterA, "c");
  assert.equal(progress.completed, 1);
  assert.equal(progress.total, 3);
  assert.deepEqual(progress.queued, ["b", "c"]);
});

test("draining resets to idle", () => {
  const drained = progressFinished(progressStarted(progressEnqueued(IDLE_PROGRESS, "a"), "a"), "a");
  assert.deepEqual(drained, IDLE_PROGRESS);
  assert.equal(progressStatusLabel(drained), null);
  const next = progressEnqueued(drained, "b");
  assert.equal(next.completed, 0);
  assert.equal(next.total, 1);
});

test("status label copy", () => {
  assert.equal(
    progressStatusLabel({ active: "b", queued: ["c"], completed: 3, total: 12 }),
    "Analyzing patents: 3 of 12 done. Results save as they finish.",
  );
});
