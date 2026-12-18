import assert from "node:assert/strict";
import { test } from "node:test";
import { citationLabel, citationsInRange, compareCitations } from "./forward-citations";

test("zero citations differ from not retrieved", () => {
  assert.equal(citationLabel(null), "—");
  assert.equal(citationLabel({ count: 0, topAssignees: [], dataThrough: "2025-12-31", retrievedAt: "" }), "0");
});

test("range filter includes its bounds and hides patents without a count", () => {
  assert.equal(citationsInRange(5, 5, 5), true);
  assert.equal(citationsInRange(4, 5, null), false);
  assert.equal(citationsInRange(0, null, 3), true);
  assert.equal(citationsInRange(null, null, 3), false);
  assert.equal(citationsInRange(null, null, null), true);
});

test("patents without a count sort below zero", () => {
  assert.deepEqual([3, null, 0].sort(compareCitations), [null, 0, 3]);
});
