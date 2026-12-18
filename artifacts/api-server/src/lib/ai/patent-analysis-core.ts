import type { AiUsageMonitor, AzureResponsesClient } from "./azure-client";
import { ANALYSIS_TYPES, applicableSections, currentRuns, type AnalysisRunState } from "./analysis-state";
import { GROUP_SETTINGS, generatePatentAnalysis } from "./tasks/patent-analysis";
import { buildPatentAnalysisInput, type AnalysisClaim, type CitationInput } from "./tasks/patent-analysis-input";
import { groupOf, promptVersionFor, type Section, type SectionGroup } from "./tasks/patent-analysis-prompt";

/** Which sections a request may generate. */
export type AnalysisPart = SectionGroup | "all";

export interface AnalysisPatent {
  id: number;
  patentNumber: string;
  title: string;
  assignee: string | null;
  patentStatus: string;
  sourceStatus: string | null;
  filingDate: string | null;
  issueDate: string | null;
  inventors: unknown;
}

export interface NewAnalysisRun {
  analysisType: typeof ANALYSIS_TYPES[Section];
  triage: "HIGH" | "MEDIUM" | "LOW";
  summary: string;
  evidence: unknown;
  inputProvenance: Record<string, unknown>;
  providerProvenance: Record<string, unknown>;
}

export interface AnalysisStore<Run extends AnalysisRunState> {
  claims(patentId: number): Promise<AnalysisClaim[]>;
  citations(patentId: number): Promise<CitationInput | null>;
  runs(projectId: number, patentId: number): Promise<Run[]>;
  /** All rows and lastAnalyzedAt in one transaction. */
  save(context: { projectId: number; patentId: number; createdById: number }, runs: NewAnalysisRun[]): Promise<void>;
}

export type AnalysisLock = <T>(patentId: number, operation: () => Promise<T>) => Promise<T>;

export class AnalysisBusyError extends Error {
  constructor() {
    super("An analysis is already in progress. Please try again shortly.");
    this.name = "AnalysisBusyError";
  }
}

export async function analyzePatent<Run extends AnalysisRunState>(options: {
  patent: AnalysisPatent;
  projectId: number;
  createdById: number;
  store: AnalysisStore<Run>;
  lock: AnalysisLock;
  monitor: AiUsageMonitor;
  /** Throws when new metrics must not be generated (the case-law pack). The overview is not gated. */
  assertCanGenerateMetrics: () => void;
  /** Defaults to "all": the overview, then the metrics. */
  part?: AnalysisPart;
  client?: AzureResponsesClient;
}) {
  const { patent, projectId, createdById, store } = options;
  const part = options.part ?? "all";
  const load = async () => {
    const [claims, citations] = await Promise.all([store.claims(patent.id), store.citations(patent.id)]);
    const { input, provenance } = buildPatentAnalysisInput(patent, claims, citations);
    const runs = currentRuns(await store.runs(projectId, patent.id), provenance.currentClaimVersions);
    const missing = applicableSections(input.claims.length > 0)
      .filter((section) => !runs[section] && (part === "all" || groupOf(section) === part));
    return { input, provenance, runs, missing };
  };

  // Checked before locking so a repeat request never reports "busy".
  const before = await load();
  if (!before.missing.length) return { runs: before.runs, created: [] as Section[], missing: before.missing };

  // Without pack approval only the overview may be generated; a metrics-only request is refused.
  let metricsAllowed = true;
  if (before.missing.some((section) => groupOf(section) === "metrics")) {
    try {
      options.assertCanGenerateMetrics();
    } catch (error) {
      if (!before.missing.includes("overview")) throw error;
      metricsAllowed = false;
    }
  }

  return options.lock(patent.id, async () => {
    const state = await load();
    if (!state.missing.length) return { runs: state.runs, created: [] as Section[], missing: state.missing };
    const requested = state.missing.filter((section) => metricsAllowed || groupOf(section) === "overview");
    if (!requested.length) return { runs: state.runs, created: [] as Section[], missing: state.missing };
    const { accepted, rejected } = await generatePatentAnalysis({
      projectId,
      patentId: patent.id,
      input: state.input,
      sections: requested,
      prohibitedDetails: [
        { label: "patent number", value: patent.patentNumber },
        { label: "patent number", value: patent.patentNumber.replace(/\D/g, "") },
        { label: "patent title", value: patent.title },
        { label: "filing date", value: patent.filingDate ?? "" },
        { label: "issue date", value: patent.issueDate ?? "" },
        ...(Array.isArray(patent.inventors) ? patent.inventors : [])
          .filter((inventor): inventor is string => typeof inventor === "string")
          .map((inventor) => ({ label: "inventor name", value: inventor })),
      ],
      client: options.client,
      monitor: options.monitor,
      save: ({ call, model, accepted: sections }) => store.save(
        { projectId, patentId: patent.id, createdById },
        sections.map(({ section, output }): NewAnalysisRun => ({
          analysisType: ANALYSIS_TYPES[section],
          ...(section === "overview"
            ? { triage: output.attention, summary: output.summary, evidence: { drivers: [], sources: [] } }
            : { triage: output.level, summary: output.rationale, evidence: { drivers: output.drivers, sources: output.sources } }),
          inputProvenance: state.provenance,
          providerProvenance: {
            provider: "ZK_MANAGED_AI",
            deployment: call.deployment,
            model,
            api: "responses",
            task: call.task,
            promptVersion: promptVersionFor(section),
            maxOutputTokens: GROUP_SETTINGS[groupOf(section)].maxOutputTokens,
            reasoningEffort: call.reasoningEffort,
            inputTokens: call.inputTokens,
            cachedTokens: call.cachedTokens,
            outputTokens: call.outputTokens,
            reasoningTokens: call.reasoningTokens,
            webSearchRequests: call.webSearchRequests,
            attempt: call.attempt,
            responseId: call.responseId,
            timestamp: new Date().toISOString(),
          },
        })),
      ),
    });
    const notRequested = state.missing.filter((section) => !requested.includes(section));
    return {
      runs: currentRuns(await store.runs(projectId, patent.id), state.provenance.currentClaimVersions),
      created: accepted,
      missing: [...rejected, ...notRequested] as readonly Section[],
    };
  });
}
