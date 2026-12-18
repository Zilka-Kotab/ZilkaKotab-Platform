import assert from "node:assert/strict";
import { test } from "node:test";
import {
  overviewFacts,
  withoutStatusSentences,
  validatePatentOverviewOutput,
} from "../src/lib/ai/tasks/overview-validation";
import {
  buildPatentAnalysisInput,
  claimVersionSnapshot,
  hasSamePatentClaimVersions,
  type AnalysisClaim,
} from "../src/lib/ai/tasks/patent-analysis-input";
import { getNextMaintenanceFee } from "../src/lib/patent-maintenance";

const overviewInput = (record: typeof patent, claimList: AnalysisClaim[], at = new Date("2024-01-01T12:00:00Z")) =>
  overviewFacts(buildPatentAnalysisInput(record, claimList, null, at).input);

const patent = {
  patentNumber: "US12345678B2",
  title: "Test patent title",
  assignee: "Example Corp",
  patentStatus: "Active",
  sourceStatus: "Active",
  filingDate: "2020-01-02",
  issueDate: "2020-02-03",
  earliestPriorityDate: "2019-01-01",
  inventors: ["Test Inventor"],
};

const claims: AnalysisClaim[] = [
  {
    id: 1,
    publicId: "claim-public-1",
    claimNumber: "1",
    version: 2,
    claimText: "A system for identifying abnormal readings in a distributed sensor network.",
    claimType: "INDEPENDENT",
    dependsOnClaimNumber: null,
    selectedForMonitoring: true,
  },
  {
    id: 2,
    publicId: "claim-public-2",
    claimNumber: "2",
    version: 1,
    claimText: "The system of claim 1.",
    claimType: "DEPENDENT",
    dependsOnClaimNumber: "1",
    selectedForMonitoring: false,
  },
];

const SUMMARY = "This invention, assigned to Example Corp, uses a distributed sensor network to identify unusual equipment behavior before it interrupts factory operations. It helps technicians target inspections and reduce avoidable downtime.";

test("claim comparison follows content and selection, not version numbers", () => {
  const current = claimVersionSnapshot(claims);
  const reissued = claimVersionSnapshot(claims.map((claim) => ({
    ...claim, version: claim.version + 1, publicId: `${claim.publicId}-new`, claimText: `${claim.claimText}  `,
  })));
  assert.equal(hasSamePatentClaimVersions(reissued, current), true);
  const changed = (edit: Partial<AnalysisClaim>) =>
    hasSamePatentClaimVersions(claimVersionSnapshot(claims.map((claim, index) => index ? claim : { ...claim, ...edit })), current);
  assert.equal(changed({ claimText: "A different claim." }), false);
  assert.equal(changed({ selectedForMonitoring: false }), false);
  assert.equal(changed({ claimType: "DEPENDENT", dependsOnClaimNumber: "2" }), false);
  assert.equal(hasSamePatentClaimVersions(current.slice(1), current), false);
  assert.equal(hasSamePatentClaimVersions([{ claimNumber: "1", version: 2 }], current), false);
});

test("maintenance fee calculation provides due date and window without inventing an amount", () => {
  assert.deepEqual(
    getNextMaintenanceFee("2020-02-03", "Active", new Date("2024-01-01T12:00:00Z")),
    {
      availability: "UPCOMING",
      window: "3.5-year fee",
      dueDate: "2023-08-03",
      graceEndDate: "2024-02-03",
    },
  );
  assert.equal(getNextMaintenanceFee(null, "Active").availability, "UNKNOWN");
  assert.equal(getNextMaintenanceFee("2020-02-03", "Expired - Fee Related").availability, "NONE");
});

const check = (summary: string, details: Parameters<typeof validatePatentOverviewOutput>[2] = [], facts = overviewInput(patent, claims)) =>
  validatePatentOverviewOutput({ summary, attention: "LOW" }, facts, details);

test("overview output rejects unsupported or prohibited content", () => {
  check(SUMMARY);
  for (const summary of [
    SUMMARY.replace("factory operations", "99 factories"),
    SUMMARY.replace("factory operations", "operations on August 3, 2024"),
    SUMMARY.replace("This invention", "We developed this invention"),
    SUMMARY.replace("Example Corp", "Other Corp"),
    SUMMARY.replace("to identify", "which infringes others and is used to identify"),
    SUMMARY.replace("helps technicians", "expires in 2040 and helps technicians"),
    SUMMARY.replace("factory operations", "operations\n- bullet"),
  ]) assert.throws(() => check(summary), summary);
  assert.throws(() => check(SUMMARY.replace("sensor network", "Test patent title"), [{ label: "patent title", value: "Test patent title" }]));
});

test("overview length is guidance: short and long summaries pass, runaway output does not", () => {
  check("This invention, assigned to Example Corp, finds unusual sensor readings.");
  const padded = (count: number) => SUMMARY.replace("uses a", `uses ${"carefully ".repeat(count)}a`);
  check(padded(100));
  assert.throws(() => check(padded(300)));
});

test("status and fee text is removed from old and new overviews, and nothing else is", () => {
  for (const tail of [
    " The USPTO record lists the patent as active, and the next maintenance fee is the 3.5-year fee due August 3, 2027.",
    " The USPTO status is Expired - Fee Related. There is no upcoming maintenance fee.",
    " The U.S. Patent and Trademark Office (USPTO) lists the patent as active. Maintenance fee timing cannot be determined from the current record.",
    " The patent is issued. The 7.5-year fee is due August 3, 2027.",
    " The patent expired due to nonpayment.",
    " The record shows Patented Case status.", " The record shows a patented case.", " The current record lists it as expired.",
  ]) assert.equal(withoutStatusSentences(SUMMARY + tail), SUMMARY, tail);
  const claimLike = "This invention tracks orders. It marks a subscription as expired and reports a maintenance window in the U.S. Market data is retained.";
  assert.equal(withoutStatusSentences(claimLike), claimLike);
  assert.throws(() => check("This invention, assigned to Example Corp, finds readings and has a maintenance fee due."));
});

test("a title that is also the claims' own name for the invention may be used", () => {
  const title = [{ label: "patent title", value: "DISTRIBUTED SENSOR NETWORK" }];
  check(SUMMARY, title);
  assert.throws(() => check(SUMMARY, title, { assignee: "Example Corp", claimTexts: ["A method of mixing paint."] }));
});
