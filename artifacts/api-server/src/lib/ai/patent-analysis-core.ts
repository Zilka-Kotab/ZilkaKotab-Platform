import type { AiUsageMonitor, AzureResponsesClient } from "./azure-client";
import { ANALYSIS_TYPES, applicableSections, currentRuns, type AnalysisRunState } from "./analysis-state";
import { generatePatentAnalysis, PROMPT_VERSION } from "./tasks/patent-analysis";
import { buildPatentAnalysisInput, type AnalysisClaim, type CitationInput } from "./tasks/patent-analysis-input";
import type { Section } from "./tasks/patent-analysis-prompt";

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
  /** Throws when new analysis must not be generated. */
  assertCanGenerate: () => void;
  client?: AzureResponsesClient;
}) {
  const { patent, projectId, createdById, store } = options;
  const load = async () => {
    const [claims, citations] = await Promise.all([store.claims(patent.id), store.citations(patent.id)]);
    const { input, provenance } = buildPatentAnalysisInput(patent, claims, citations);
    const runs = currentRuns(await store.runs(projectId, patent.id), provenance.currentClaimVersions);
    const missing = applicableSections(input.claims.length > 0).filter((section) => !runs[section]);
    return { input, provenance, runs, missing };
  };

  // Checked before locking so a repeat request never reports "busy".
  const before = await load();
  if (!before.missing.length) return { runs: before.runs, created: [] as Section[], missing: before.missing };

  options.assertCanGenerate();

  return options.lock(patent.id, async () => {
    const state = await load();
    if (!state.missing.length) return { runs: state.runs, created: [] as Section[], missing: state.missing };
    const { accepted, rejected } = await generatePatentAnalysis({
      projectId,
      patentId: patent.id,
      input: state.input,
      sections: state.missing,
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
            promptVersion: PROMPT_VERSION,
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
    return {
      runs: currentRuns(await store.runs(projectId, patent.id), state.provenance.currentClaimVersions),
      created: accepted,
      missing: rejected as readonly Section[],
    };
  });
}
