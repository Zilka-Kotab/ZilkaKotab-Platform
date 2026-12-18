import { withoutStatusSentences } from "./tasks/overview-validation";
import { hasSamePatentClaimVersions, type PatentClaimVersionSnapshot } from "./tasks/patent-analysis-input";
import { METRICS, PROMPT_VERSION, SECTIONS, type Section } from "./tasks/patent-analysis-prompt";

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

function isCurrent(run: AnalysisRunState, snapshot: PatentClaimVersionSnapshot[]) {
  return run.provider === "ZK_MANAGED_AI"
    && (run.providerProvenance as Record<string, unknown> | null)?.promptVersion === PROMPT_VERSION
    && hasSamePatentClaimVersions((run.inputProvenance as Record<string, unknown> | null)?.currentClaimVersions, snapshot);
}

/**
 * The overview is generated once per patent, so any Firm AI overview counts whatever its
 * prompt or claim versions. Metrics follow the current claims and prompt.
 */
function isUsable(section: Section, run: AnalysisRunState, snapshot: PatentClaimVersionSnapshot[]) {
  return section === "overview" ? run.provider === "ZK_MANAGED_AI" : isCurrent(run, snapshot);
}

/** Newest usable run per section. */
export function currentRuns<T extends AnalysisRunState>(
  runs: T[],
  snapshot: PatentClaimVersionSnapshot[],
): Partial<Record<Section, T>> {
  const newestFirst = [...runs].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const result: Partial<Record<Section, T>> = {};
  for (const section of SECTIONS) {
    const run = newestFirst.find((item) => item.analysisType === ANALYSIS_TYPES[section] && isUsable(section, item, snapshot));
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
  const overview = current.overview;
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
