import { and, desc, eq, inArray } from "drizzle-orm";
import {
  analysisRunsTable,
  db,
  monitoredPatentsTable,
  patentClaimsTable,
  patentForwardCitationsTable,
} from "@workspace/db";
import { withAnalysisLock } from "./analysis-lock";
import { ANALYSIS_TYPES } from "./analysis-state";
import { analyzePatent, type AnalysisPart, type AnalysisStore } from "./patent-analysis-core";
import type { CitationInput } from "./tasks/patent-analysis-input";
import { AzureStructuredOutputError } from "./azure-client";
import { packAllowsGeneration } from "./case-law-reference-pack";
import { databaseUsageMonitor } from "./usage-store";

const databaseAnalysisStore: AnalysisStore<typeof analysisRunsTable.$inferSelect> = {
  claims: (patentId) => db.select().from(patentClaimsTable).where(eq(patentClaimsTable.patentId, patentId)),
  async citations(patentId) {
    const [row] = await db.select().from(patentForwardCitationsTable)
      .where(eq(patentForwardCitationsTable.patentId, patentId)).limit(1);
    return row ? {
      count: row.citationCount,
      topAssignees: row.topAssignees as CitationInput["topAssignees"],
      dataThrough: row.dataThrough,
    } : null;
  },
  runs: (projectId, patentId) => db.select().from(analysisRunsTable).where(and(
    eq(analysisRunsTable.projectId, projectId),
    eq(analysisRunsTable.patentId, patentId),
    inArray(analysisRunsTable.analysisType, Object.values(ANALYSIS_TYPES)),
  )).orderBy(desc(analysisRunsTable.createdAt)),
  async save({ projectId, patentId, createdById }, runs) {
    await db.transaction(async (tx) => {
      const [saved] = await tx.insert(analysisRunsTable).values(runs.map((run) => ({
        ...run,
        projectId,
        patentId,
        claimId: null,
        provider: "ZK_MANAGED_AI" as const,
        reviewStatus: "UNREVIEWED" as const,
        limitationAnalysis: [],
        createdById,
      }))).returning({ createdAt: analysisRunsTable.createdAt });
      await tx.update(monitoredPatentsTable).set({ lastAnalyzedAt: saved.createdAt })
        .where(eq(monitoredPatentsTable.id, patentId));
    });
  },
};

function assertPackApproved() {
  if (packAllowsGeneration()) return;
  throw new AzureStructuredOutputError(
    "AI_NOT_APPROVED",
    "The case-law reference pack is still a draft. No metrics were requested.",
  );
}

export function createPatentAnalysis(options: {
  patent: typeof monitoredPatentsTable.$inferSelect;
  projectId: number;
  createdById: number;
  part?: AnalysisPart;
}) {
  return analyzePatent({
    ...options,
    store: databaseAnalysisStore,
    lock: withAnalysisLock,
    monitor: databaseUsageMonitor,
    assertCanGenerateMetrics: assertPackApproved,
  });
}
