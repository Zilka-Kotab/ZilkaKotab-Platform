import { withoutStatusSentences } from "./tasks/overview-validation";
import { hasSamePatentClaimVersions, type PatentClaimVersionSnapshot } from "./tasks/patent-analysis-input";
import { METRICS, promptVersionFor, SECTIONS, type Section } from "./tasks/patent-analysis-prompt";

export const ANALYSIS_TYPES = {
  overview: "OVERVIEW",
  detectability: "DETECTABILITY",
  infringement: "INFRINGEMENT",
  validity: "VALIDITY",
  claimScope: "CLAIM_SCOPE",
} as const satisfies Record<Section, string>;

export interface AnalysisRunState {
  provider: string;
  analysisType: string;
  triage: string;
  summary: string;
  evidence: unknown;
  inputProvenance: unknown;
  providerProvenance: unknown;
  createdAt: Date;
}

/** Current when it matches the section's own prompt version and the patent's current claim versions. */
function isCurrent(section: Section, run: AnalysisRunState, snapshot: PatentClaimVersionSnapshot[]) {
  return run.provider === "ZK_MANAGED_AI"
    && (run.providerProvenance as Record<string, unknown> | null)?.promptVersion === promptVersionFor(section)
    && hasSamePatentClaimVersions((run.inputProvenance as Record<string, unknown> | null)?.currentClaimVersions, snapshot);
}

const newestFirst = <T extends AnalysisRunState>(runs: T[]) =>
  [...runs].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

/** Newest current run per section. */
export function currentRuns<T extends AnalysisRunState>(
  runs: T[],
  snapshot: PatentClaimVersionSnapshot[],
): Partial<Record<Section, T>> {
  const sorted = newestFirst(runs);
  const result: Partial<Record<Section, T>> = {};
  for (const section of SECTIONS) {
    const run = sorted.find((item) => item.analysisType === ANALYSIS_TYPES[section] && isCurrent(section, item, snapshot));
    if (run) result[section] = run;
  }
  return result;
}

/** Without a selected independent claim there is no invention text to describe or assess. */
export function applicableSections(hasClaims: boolean): readonly Section[] {
  return hasClaims ? SECTIONS : [];
}

export function serializeCurrentAnalysis(
  runs: AnalysisRunState[],
  snapshot: PatentClaimVersionSnapshot[],
  hasClaims: boolean,
) {
  const current = currentRuns(runs, snapshot);
  // A stale Firm AI overview stays visible until its replacement is saved; it is still listed as missing.
  const overview = current.overview
    ?? newestFirst(runs).find((run) => run.analysisType === ANALYSIS_TYPES.overview && run.provider === "ZK_MANAGED_AI");
  return {
    overview: overview ? { summary: withoutStatusSentences(overview.summary), createdAt: overview.createdAt } : null,
    metrics: Object.fromEntries(METRICS.map((metric) => {
      const run = current[metric];
      const evidence = (run?.evidence ?? {}) as { drivers?: unknown[]; sources?: unknown[] };
      return [metric, run ? {
        level: run.triage,
        rationale: run.summary,
        drivers: evidence.drivers ?? [],
        sources: evidence.sources ?? [],
        createdAt: run.createdAt,
      } : null];
    })),
    missing: applicableSections(hasClaims).filter((section) => !current[section]),
  };
}
