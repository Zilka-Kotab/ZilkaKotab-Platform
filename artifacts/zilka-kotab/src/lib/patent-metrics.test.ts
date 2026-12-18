import assert from "node:assert/strict";
import { test } from "node:test";
import type { CurrentAnalysis, CurrentMetric } from "./api-portal";
import { analysisRunIsMetric, latestNarrativeRun, matchesMetricFilter, metricInitial, metricTileLabel, needsAnalysis, safeExternalUrl } from "./patent-metrics";

const metric = (level: CurrentMetric["level"]): CurrentMetric =>
  ({ level, rationale: "r", drivers: [], sources: [], createdAt: "2026-11-24" });
const analysis: CurrentAnalysis = {
  overview: null,
  metrics: { detectability: metric("HIGH"), infringement: metric("MEDIUM"), validity: metric("LOW"), claimScope: null },
  missing: ["overview", "claimScope"],
};

test("tiles show the level, then analyzing, then not analyzed", () => {
  assert.equal(metricTileLabel(analysis, "detectability", true), "High");
  assert.equal(metricTileLabel(analysis, "infringement", false), "Medium");
  assert.equal(metricTileLabel(analysis, "validity", false), "Low");
  assert.equal(metricTileLabel(analysis, "claimScope", true), "Analyzing…");
  assert.equal(metricTileLabel(analysis, "claimScope", false), "Not analyzed");
  assert.equal(metricTileLabel(undefined, "validity", false), "Not analyzed");
  // A section that does not apply (no selected claims) is not being analyzed.
  assert.equal(metricTileLabel({ ...analysis, missing: ["overview"] }, "claimScope", true), "Not analyzed");
});

test("rows show initials", () => {
  assert.deepEqual((["detectability", "infringement", "validity", "claimScope"] as const).map((key) => metricInitial(analysis, key)), ["H", "M", "L", "—"]);
});

test("filters use real values", () => {
  assert.equal(matchesMetricFilter(analysis, "detectability", "ALL"), true);
  assert.equal(matchesMetricFilter(analysis, "detectability", "HIGH"), true);
  assert.equal(matchesMetricFilter(analysis, "detectability", "LOW"), false);
  assert.equal(matchesMetricFilter(analysis, "claimScope", "NOT_ANALYZED"), true);
  assert.equal(matchesMetricFilter(undefined, "claimScope", "NOT_ANALYZED"), true);
  assert.equal(matchesMetricFilter(analysis, "validity", "NOT_ANALYZED"), false);
});

test("only patents with missing sections are requested", () => {
  assert.equal(needsAnalysis(analysis), true);
  assert.equal(needsAnalysis({ ...analysis, missing: [] }), false);
  assert.equal(needsAnalysis(undefined), false);
});

test("the latest narrative skips metric rows", () => {
  const runs = [{ analysisType: "VALIDITY" }, { analysisType: "OVERVIEW" }, { analysisType: "GENERAL" }];
  assert.equal(analysisRunIsMetric(runs[0]), true);
  assert.equal(latestNarrativeRun(runs), runs[1]);
  assert.equal(latestNarrativeRun([runs[0]]), undefined);
});

test("only web addresses become links", () => {
  assert.equal(safeExternalUrl("https://example.com/a"), "https://example.com/a");
  assert.equal(safeExternalUrl("javascript:alert(1)"), null);
  assert.equal(safeExternalUrl("not a url"), null);
});
