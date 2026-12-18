import { Router } from "express";
import { and, asc, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import {
  analysisReviewsTable,
  analysisRunsTable,
  attorneyClientsTable,
  patentAttorneyNoteHistoryTable,
  patentAttorneyNotesTable,
  claimLimitationHistoryTable,
  claimLimitationStructuresTable,
  claimLimitationsTable,
  clientToolsTable,
  clientUsersTable,
  db,
  monitoredPatentsTable,
  patentImportDraftsTable,
  patentClaimsTable,
  patentForwardCitationsTable,
  projectAiConfigsTable,
  projectsTable,
  projectUsersTable,
  projectWorkspaceItemsTable,
  portalUsersTable,
  toolsTable,
  clientsTable,
  type AiProcessingProvider,
  type DataClassification,
  type PatentRecommendation,
  type PortalUser,
} from "@workspace/db";
import { requireAdmin, requirePortalAccess } from "../middlewares/portalAccess";
import { projectRelations, serializeClient, serializeProject, serializeTool } from "../lib/portal-resources";
import { logger } from "../lib/logger";
import { normalizePatentNumbers, normalizePatentStatus, retrievePatent, searchPatentsByAssignee, UsptoImportError, type PatentImportPayload } from "../lib/uspto";
import { clientCanViewAnalysisRun, effectiveProjectAiProvider, manualAnalysisAllowed, manualAnalysisRunErrorStatus } from "../lib/patent-monitor-security";

import { planClaimRefresh } from "../lib/patent-claim-refresh";
import { isAzureConfigured, AzureStructuredOutputError } from "../lib/ai/azure-client";
import { serializeCurrentAnalysis } from "../lib/ai/analysis-state";
import { AnalysisBusyError } from "../lib/ai/patent-analysis-core";
import { createPatentAnalysis } from "../lib/ai/patent-analysis-service";
import type { AnalysisPart } from "../lib/ai/patent-analysis-core";
import { METRICS_PROMPT_VERSION, OVERVIEW_PROMPT_VERSION } from "../lib/ai/tasks/patent-analysis-prompt";
import { withoutStatusSentences } from "../lib/ai/tasks/overview-validation";
import { claimVersionSnapshot } from "../lib/ai/tasks/patent-analysis-input";
import { serializeCitationSummary } from "../lib/forward-citations/collect";
import { getNextMaintenanceFee } from "../lib/patent-maintenance";

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const publicIdOf = (value: unknown) => typeof value === "string" && UUID.test(value) ? value : "";
const validId = (value: number) => Number.isSafeInteger(value) && value > 0;
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const patentRecommendation = (value: unknown): PatentRecommendation | null =>
  value === "NOT_ANALYZED" || value === "MAINTAIN" || value === "REVIEW" || value === "PRUNE"
    ? value
    : null;
const provider = (value: unknown): AiProcessingProvider | null =>
  value === "CLIENT_MICROSOFT" || value === "ZK_MANAGED_AI" || value === "MANUAL" ? value : null;
const classification = (value: unknown): DataClassification | null =>
  value === "PUBLIC_SOURCE" || value === "CLIENT_CONFIDENTIAL" || value === "ATTORNEY_WORK_PRODUCT" ? value : null;
const triage = (value: unknown) =>
  value === "HIGH" || value === "MEDIUM" || value === "LOW" ? value : null;
const reviewStatus = (value: unknown) =>
  value === "CLIENT_REVIEWED" || value === "ATTORNEY_REVIEWED" || value === "FINAL" ? value : null;
const jsonArray = (value: unknown) => Array.isArray(value) ? value : [];
const jsonObject = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

async function accessibleProject(user: PortalUser, projectPublicId: string) {
  const [project] = await db.select().from(projectsTable).where(and(
    eq(projectsTable.publicId, projectPublicId),
    eq(projectsTable.active, true),
  )).limit(1);
  if (!project) return null;
  if (user.role !== "ADMIN") {
    const assignment = user.role === "CLIENT"
      ? await db.select().from(clientUsersTable).where(and(eq(clientUsersTable.userId, user.id), eq(clientUsersTable.clientId, project.clientId))).limit(1)
      : await db.select().from(attorneyClientsTable).where(and(eq(attorneyClientsTable.attorneyUserId, user.id), eq(attorneyClientsTable.clientId, project.clientId))).limit(1);
    if (!assignment.length) return null;
  }
  const enabled = await db.select().from(clientToolsTable).where(and(
    eq(clientToolsTable.clientId, project.clientId),
    eq(clientToolsTable.toolId, project.toolId),
    eq(clientToolsTable.active, true),
  )).limit(1);
  if (!enabled.length) return null;
  if (user.role === "CLIENT") {
    const permission = await db.select().from(projectUsersTable).where(and(
      eq(projectUsersTable.userId, user.id),
      eq(projectUsersTable.projectId, project.id),
    )).limit(1);
    if (!permission.length) return null;
  }
  return project;
}

async function patentProject(user: PortalUser, patentPublicId: string) {
  const [patent] = await db.select().from(monitoredPatentsTable).where(eq(monitoredPatentsTable.publicId, patentPublicId)).limit(1);
  const [project] = patent
    ? await db.select().from(projectsTable).where(eq(projectsTable.id, patent.projectId)).limit(1)
    : [];
  if (!patent || !project || !(await accessibleProject(user, project.publicId))) return null;
  return patent;
}

async function patentClaimContext(user: PortalUser, patentPublicId: string, claimPublicId: string) {
  const patent = await patentProject(user, patentPublicId);
  if (!patent) return null;
  const [claim] = await db.select().from(patentClaimsTable).where(eq(patentClaimsTable.publicId, claimPublicId)).limit(1);
  if (!claim || claim.patentId !== patent.id) return null;
  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, patent.projectId)).limit(1);
  if (!project) return null;
  return { patent, claim, project };
}

function serializeClaim(claim: typeof patentClaimsTable.$inferSelect, patentPublicId: string) {
  return {
    publicId: claim.publicId,
    patentId: patentPublicId,
    claimNumber: claim.claimNumber,
    version: claim.version,
    claimText: claim.claimText,
    claimType: claim.claimType,
    dependsOnClaimNumber: claim.dependsOnClaimNumber,
    source: claim.source,
    sourceIdentifier: claim.sourceIdentifier,
    retrievedAt: claim.retrievedAt,
    verificationStatus: claim.verificationStatus,
    selectedForMonitoring: claim.selectedForMonitoring,
    createdAt: claim.createdAt,
  };
}

function serializeLimitation(limitation: typeof claimLimitationsTable.$inferSelect) {
  return {
    publicId: limitation.publicId,
    sequence: limitation.sequence,
    identifier: limitation.identifier,
    limitationText: limitation.limitationText,
    creationMethod: limitation.creationMethod,
    verificationStatus: limitation.verificationStatus,
    verifiedById: limitation.verifiedById,
    verifiedAt: limitation.verifiedAt,
    createdAt: limitation.createdAt,
    updatedAt: limitation.updatedAt,
  };
}

function serializeLimitationStructure(
  structure: typeof claimLimitationStructuresTable.$inferSelect | null,
  verifiedBy: typeof portalUsersTable.$inferSelect | null,
  claimVersionPublicId: string,
) {
  return structure
    ? {
        publicId: structure.publicId,
        claimVersionId: claimVersionPublicId,
        state: structure.state,
        verifiedBy: verifiedBy ? { publicId: verifiedBy.publicId, name: verifiedBy.name } : null,
        verifiedAt: structure.verifiedAt,
        createdAt: structure.createdAt,
        updatedAt: structure.updatedAt,
      }
    : null;
}

function limitationLetter(sequence: number) {
  let value = sequence;
  let letters = "";
  while (value > 0) {
    value -= 1;
    letters = String.fromCharCode(65 + (value % 26)) + letters;
    value = Math.floor(value / 26);
  }
  return letters || "A";
}

function defaultLimitationIdentifier(claimNumber: string, sequence: number) {
  return `${claimNumber}${limitationLetter(sequence)}`;
}

function limitationEditor(user: PortalUser) {
  return user.role === "ATTORNEY" || user.role === "ADMIN";
}

type LimitationHistoryAction = "CREATED" | "UPDATED" | "SPLIT" | "MERGED" | "REORDERED" | "DELETED" | "VERIFIED" | "UNVERIFIED";

async function writeLimitationHistory(
  tx: any,
  limitation: typeof claimLimitationsTable.$inferSelect,
  action: LimitationHistoryAction,
  actorId: number,
) {
  await tx.insert(claimLimitationHistoryTable).values({
    structureId: limitation.structureId,
    limitationId: limitation.id,
    action,
    sequence: limitation.sequence,
    identifier: limitation.identifier,
    limitationText: limitation.limitationText,
    creationMethod: limitation.creationMethod,
    verificationStatus: limitation.verificationStatus,
    actorId,
  });
}

async function ensureLimitationStructure(tx: any, claimVersionId: number, actorId: number) {
  let [structure] = await tx.select().from(claimLimitationStructuresTable)
    .where(eq(claimLimitationStructuresTable.claimVersionId, claimVersionId))
    .limit(1);
  if (!structure) {
    [structure] = await tx.insert(claimLimitationStructuresTable).values({
      claimVersionId,
      createdById: actorId,
    }).onConflictDoNothing({ target: claimLimitationStructuresTable.claimVersionId }).returning();
    if (!structure) {
      [structure] = await tx.select().from(claimLimitationStructuresTable)
        .where(eq(claimLimitationStructuresTable.claimVersionId, claimVersionId))
        .limit(1);
    }
  }
  return structure;
}

async function demoteLimitationStructure(tx: any, structure: typeof claimLimitationStructuresTable.$inferSelect, actorId: number) {
  const activeLimitations = await tx.select().from(claimLimitationsTable).where(and(
    eq(claimLimitationsTable.structureId, structure.id),
    isNull(claimLimitationsTable.deletedAt),
  ));
  if (structure.state === "VERIFIED") {
    for (const limitation of activeLimitations) {
      await writeLimitationHistory(tx, limitation, "UNVERIFIED", actorId);
    }
  }
  await tx.update(claimLimitationStructuresTable).set({
    state: "DRAFT",
    verifiedById: null,
    verifiedAt: null,
    updatedAt: new Date(),
  }).where(eq(claimLimitationStructuresTable.id, structure.id));
  await tx.update(claimLimitationsTable).set({
    verificationStatus: "DRAFT",
    verifiedById: null,
    verifiedAt: null,
    updatedById: actorId,
    updatedAt: new Date(),
  }).where(and(
    eq(claimLimitationsTable.structureId, structure.id),
    isNull(claimLimitationsTable.deletedAt),
  ));
  return activeLimitations;
}

async function limitationAnalysisData(context: Awaited<ReturnType<typeof patentClaimContext>>, user: PortalUser) {
  if (!context) return null;
  const [structure] = await db.select().from(claimLimitationStructuresTable)
    .where(eq(claimLimitationStructuresTable.claimVersionId, context.claim.id))
    .limit(1);
  const limitations = structure
    ? await db.select().from(claimLimitationsTable).where(and(
        eq(claimLimitationsTable.structureId, structure.id),
        isNull(claimLimitationsTable.deletedAt),
      )).orderBy(asc(claimLimitationsTable.sequence), asc(claimLimitationsTable.id))
    : [];
  const visibleLimitations = user.role === "CLIENT" && structure?.state !== "VERIFIED" ? [] : limitations;
  const [verifiedBy] = structure?.verifiedById
    ? await db.select().from(portalUsersTable).where(eq(portalUsersTable.id, structure.verifiedById)).limit(1)
    : [];
  const history = structure && limitationEditor(user)
    ? await db.select().from(claimLimitationHistoryTable)
      .where(eq(claimLimitationHistoryTable.structureId, structure.id))
      .orderBy(desc(claimLimitationHistoryTable.createdAt))
    : [];
  const actorIds = [...new Set(history.map((entry) => entry.actorId))];
  const actors = actorIds.length
    ? await db.select().from(portalUsersTable).where(inArray(portalUsersTable.id, actorIds))
    : [];
  const actorsById = new Map(actors.map((actor) => [actor.id, actor]));
  return {
    patent: serializePatent(context.patent, context.project.publicId, [context.claim]),
    project: await serializeProject(context.project),
    client: serializeClient((await projectRelations(context.project)).client),
    tool: serializeTool((await projectRelations(context.project)).tool),
    claim: serializeClaim(context.claim, context.patent.publicId),
    structure: serializeLimitationStructure(structure ?? null, verifiedBy ?? null, context.claim.publicId),
    limitations: visibleLimitations.map(serializeLimitation),
    history: history.map((entry) => ({
      publicId: entry.publicId,
      action: entry.action,
      limitationId: entry.limitationId,
      sequence: entry.sequence,
      identifier: entry.identifier,
      limitationText: entry.limitationText,
      verificationStatus: entry.verificationStatus,
      actor: actorsById.has(entry.actorId)
        ? { publicId: actorsById.get(entry.actorId)!.publicId, name: actorsById.get(entry.actorId)!.name }
        : null,
      createdAt: entry.createdAt,
    })),
    permissions: {
      canEdit: limitationEditor(user),
      canVerify: limitationEditor(user),
      canViewHistory: limitationEditor(user),
    },
    ai: {
      operation: "PARSE_CLAIM_LIMITATIONS",
      enabled: false,
      message: "AI processing not configured",
    },
  };
}

function latestClaims(claims: typeof patentClaimsTable.$inferSelect[]) {
  const current = new Map<string, typeof patentClaimsTable.$inferSelect>();
  for (const claim of claims) {
    const existing = current.get(claim.claimNumber);
    if (!existing || claim.version > existing.version) current.set(claim.claimNumber, claim);
  }
  return [...current.values()].sort((a, b) => Number(a.claimNumber) - Number(b.claimNumber));
}

function serializePatent(
  patent: typeof monitoredPatentsTable.$inferSelect,
  projectPublicId: string,
  claims: typeof patentClaimsTable.$inferSelect[],
  attorneyNote?: AttorneyNoteView,
  forwardCitations?: typeof patentForwardCitationsTable.$inferSelect,
  runs?: typeof analysisRunsTable.$inferSelect[],
) {
  const patentStatus = normalizePatentStatus(
    patent.issueDate,
    patent.sourceStatus ?? patent.patentStatus,
    patent.source === "USPTO" && Boolean(patent.sourceUrl),
  );
  return {
    publicId: patent.publicId,
    projectId: projectPublicId,
    patentNumber: patent.patentNumber,
    title: patent.title,
    applicationNumber: patent.applicationNumber,
    filingDate: patent.filingDate,
    issueDate: patent.issueDate,
    earliestPriorityDate: patent.earliestPriorityDate,
    assignee: patent.assignee,
    inventors: patent.inventors,
    abstract: patent.abstract,
    patentStatus,
    sourceStatus: patent.sourceStatus ?? patent.patentStatus,
    nextMaintenanceFee: getNextMaintenanceFee(
      patent.issueDate,
      patent.sourceStatus ?? patent.patentStatus,
    ),
    jurisdiction: patent.jurisdiction,
    sourceUrl: patent.sourceUrl,
    source: patent.source,
    sourceIdentifier: patent.sourceIdentifier,
    retrievalMethod: patent.retrievalMethod,
    retrievedAt: patent.retrievedAt,
    verificationStatus: patent.verificationStatus,
    monitoringActive: patent.monitoringActive,
    recommendation: patent.recommendation,
    archivedAt: patent.archivedAt,
    lastAnalyzedAt: patent.lastAnalyzedAt,
    attorneyNotes: attorneyNote ? serializeAttorneyNote(attorneyNote) : undefined,
    forwardCitations: serializeCitationSummary(forwardCitations),
    analysis: runs ? serializeCurrentAnalysis(
      runs,
      claimVersionSnapshot(claims),
      latestClaims(claims).some((claim) => claim.claimType === "INDEPENDENT" && claim.selectedForMonitoring),
    ) : undefined,
    createdAt: patent.createdAt,
    claims: latestClaims(claims).map((claim) => serializeClaim(claim, patent.publicId)),
  };
}

function draftPayload(draft: typeof patentImportDraftsTable.$inferSelect) {
  return draft.payload as PatentImportPayload;
}

function serializeImportDraft(draft: typeof patentImportDraftsTable.$inferSelect) {
  const payload = draftPayload(draft);
  return {
    publicId: draft.publicId,
    normalizedPatentNumber: draft.normalizedPatentNumber,
    status: draft.status,
    source: draft.source,
    sourceIdentifier: draft.sourceIdentifier,
    sourceUrl: draft.sourceUrl,
    retrievedAt: draft.retrievedAt,
    errors: draft.errors,
    patent: payload,
  };
}

function serializeWorkspaceItem(item: typeof projectWorkspaceItemsTable.$inferSelect, projectPublicId: string) {
  return {
    publicId: item.publicId,
    projectId: projectPublicId,
    title: item.title,
    itemType: item.itemType,
    content: item.content,
    sourceUrl: item.sourceUrl,
    classification: item.classification,
    createdAt: item.createdAt,
  };
}

function serializeReview(review: typeof analysisReviewsTable.$inferSelect, analysisRunPublicId: string) {
  return {
    publicId: review.publicId,
    analysisRunId: analysisRunPublicId,
    status: review.status,
    note: review.note,
    classification: review.classification,
    createdAt: review.createdAt,
  };
}

function serializeRun(
  run: typeof analysisRunsTable.$inferSelect,
  projectPublicId: string,
  patentsById: Map<number, string>,
  claimsById: Map<number, string>,
  reviews: typeof analysisReviewsTable.$inferSelect[],
) {
  return {
    publicId: run.publicId,
    projectId: projectPublicId,
    patentId: run.patentId ? patentsById.get(run.patentId) ?? null : null,
    claimId: run.claimId ? claimsById.get(run.claimId) ?? null : null,
    provider: run.provider,
    analysisType: run.analysisType,
    triage: run.triage,
    reviewStatus: run.reviewStatus,
    summary: run.analysisType === "OVERVIEW" ? withoutStatusSentences(run.summary) : run.summary,
    promptVersion: run.analysisType === "OVERVIEW"
      ? (run.providerProvenance as Record<string, unknown>).promptVersion ?? null
      : undefined,
    inputProvenance: run.analysisType === "OVERVIEW" ? run.inputProvenance : undefined,
    limitationAnalysis: run.limitationAnalysis,
    evidence: run.evidence,
    createdAt: run.createdAt,
    reviews: reviews.map((review) => serializeReview(review, run.publicId)),
  };
}

type AttorneyNoteView = {
  note: typeof patentAttorneyNotesTable.$inferSelect;
  history: typeof patentAttorneyNoteHistoryTable.$inferSelect[];
  actors: Map<number, typeof portalUsersTable.$inferSelect>;
};

async function loadAttorneyNotes(patentIds: number[]) {
  const notes = patentIds.length
    ? await db.select().from(patentAttorneyNotesTable).where(inArray(patentAttorneyNotesTable.patentId, patentIds))
    : [];
  if (!notes.length) return new Map<number, AttorneyNoteView>();
  const histories = await db.select().from(patentAttorneyNoteHistoryTable)
    .where(inArray(patentAttorneyNoteHistoryTable.noteId, notes.map((note) => note.id)))
    .orderBy(desc(patentAttorneyNoteHistoryTable.createdAt));
  const actorIds = [...new Set([
    ...notes.map((note) => note.createdById),
    ...notes.map((note) => note.updatedById).filter((id): id is number => id !== null),
    ...histories.map((entry) => entry.actorId),
  ])];
  const actors = actorIds.length
    ? await db.select().from(portalUsersTable).where(inArray(portalUsersTable.id, actorIds))
    : [];
  const actorsById = new Map(actors.map((actor) => [actor.id, actor]));
  return new Map(notes.map((note) => [
    note.patentId,
    {
      note,
      history: histories.filter((entry) => entry.noteId === note.id),
      actors: actorsById,
    },
  ] as const));
}

function serializeAttorneyNote(view: AttorneyNoteView) {
  const actor = (id: number | null) => {
    const user = id === null ? null : view.actors.get(id);
    return user ? { publicId: user.publicId, name: user.name } : null;
  };
  return {
    publicId: view.note.publicId,
    notes: view.note.notes,
    createdBy: actor(view.note.createdById),
    updatedBy: actor(view.note.updatedById),
    createdAt: view.note.createdAt,
    updatedAt: view.note.updatedAt,
    history: view.history.map((entry) => ({
      publicId: entry.publicId,
      notes: entry.notes,
      actor: actor(entry.actorId),
      createdAt: entry.createdAt,
    })),
  };
}

router.use("/portal", requirePortalAccess);

router.post("/portal/projects/:id/patents/search-by-assignee", async (req, res) => {
  const projectPublicId = publicIdOf(req.params.id);
  const project = projectPublicId ? await accessibleProject(req.portalUser!, projectPublicId) : null;
  if (!project) return void res.status(404).json({ error: "Project not found." });
  if (typeof req.body?.assignee !== "string") return void res.status(400).json({ error: "Enter an assignee name." });
  if (req.body?.alternateAssignees !== undefined && !Array.isArray(req.body.alternateAssignees)) {
    return void res.status(400).json({ error: "Alternate assignee names must be provided as a list." });
  }
  if (req.body?.includeAssignments !== undefined && typeof req.body.includeAssignments !== "boolean") {
    return void res.status(400).json({ error: "Choose whether to include USPTO assignment records." });
  }
  try {
    res.json(await searchPatentsByAssignee(req.body.assignee, {
      alternateAssignees: req.body.alternateAssignees,
      includeAssignments: req.body.includeAssignments,
    }));
  } catch (error) {
    if (error instanceof UsptoImportError) return void res.status(error.status).json({ error: error.message });
    req.log.error({ err: error }, "USPTO assignee search failed");
    res.status(502).json({ error: "USPTO assignee search failed. Please try again." });
  }
});

router.post("/portal/projects/:id/patent-imports/preview", async (req, res) => {
  const projectPublicId = publicIdOf(req.params.id);
  const project = projectPublicId ? await accessibleProject(req.portalUser!, projectPublicId) : null;
  if (!project) return void res.status(404).json({ error: "Project not found." });

  const input = typeof req.body?.patentNumbers === "string"
    ? req.body.patentNumbers
    : typeof req.body?.patentNumber === "string" ? req.body.patentNumber : "";
  const normalizedNumbers = normalizePatentNumbers(input);
  if (!normalizedNumbers.length) return void res.status(400).json({ error: "Enter one or more valid U.S. patent numbers." });
  if (normalizedNumbers.length > 20) return void res.status(400).json({ error: "Import up to 20 patents at a time." });

  const drafts = [];
  for (const normalizedPatentNumber of normalizedNumbers) {
    let payload: PatentImportPayload;
    let status: "READY" | "FAILED" = "READY";
    let errors: string[] = [];
    try {
      payload = await retrievePatent(normalizedPatentNumber);
      errors = payload.errors;
      if (payload.errors.length || !payload.title || !payload.claims.length) status = "FAILED";
    } catch (error) {
      status = "FAILED";
      errors = [error instanceof Error ? error.message : "USPTO retrieval failed."];
      payload = {
        normalizedPatentNumber,
        title: "",
        applicationNumber: null,
        filingDate: null,
        issueDate: null,
        earliestPriorityDate: null,
        assignee: null,
        inventors: [],
        abstract: null,
        sourceStatus: "UNKNOWN",
        patentStatus: "UNKNOWN",
        jurisdiction: "US",
        source: "USPTO",
        sourceIdentifier: normalizedPatentNumber,
        sourceUrl: null,
        retrievedAt: new Date().toISOString(),
        claims: [],
        errors,
      };
    }
    const [draft] = await db.insert(patentImportDraftsTable).values({
      projectId: project.id,
      submittedById: req.portalUser!.id,
      normalizedPatentNumber,
      status,
      source: "USPTO",
      sourceIdentifier: payload.sourceIdentifier,
      sourceUrl: payload.sourceUrl,
      retrievedAt: payload.retrievedAt ? new Date(payload.retrievedAt) : null,
      payload: payload as unknown as Record<string, unknown>,
      errors,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    }).returning();
    drafts.push(serializeImportDraft(draft));
  }
  res.status(201).json({ drafts });
});

router.post("/portal/patent-imports/:id/commit", async (req, res) => {
  const draftPublicId = publicIdOf(req.params.id);
  const [draft] = draftPublicId
    ? await db.select().from(patentImportDraftsTable).where(eq(patentImportDraftsTable.publicId, draftPublicId)).limit(1)
    : [];
  const [project] = draft ? await db.select().from(projectsTable).where(eq(projectsTable.id, draft.projectId)).limit(1) : [];
  if (!draft || !project || !(await accessibleProject(req.portalUser!, project.publicId))) {
    return void res.status(404).json({ error: "Patent import draft not found." });
  }
  if (draft.status !== "READY") return void res.status(409).json({ error: "This patent retrieval is incomplete and cannot be added automatically." });
  if (draft.expiresAt && draft.expiresAt.getTime() < Date.now()) return void res.status(409).json({ error: "This patent review has expired. Retrieve the patent again." });

  const payload = draftPayload(draft);
  const claims = Array.isArray(payload.claims) ? payload.claims : [];
  const independentClaims = claims.filter((claim) => claim.claimType === "INDEPENDENT");
  const requestedSelection = Array.isArray(req.body?.selectedClaimNumbers)
    ? req.body.selectedClaimNumbers.filter((value: unknown): value is string => typeof value === "string")
    : independentClaims.filter((claim) => claim.selectedForMonitoring).map((claim) => claim.claimNumber);
  const selectedClaimNumbers = new Set(requestedSelection);
  if (independentClaims.length && !independentClaims.some((claim) => selectedClaimNumbers.has(claim.claimNumber))) {
    return void res.status(400).json({ error: "Select at least one independent claim for monitoring." });
  }
  if ([...selectedClaimNumbers].some((claimNumber) => !independentClaims.some((claim) => claim.claimNumber === claimNumber))) {
    return void res.status(400).json({ error: "Only independent claims can be selected for monitoring." });
  }

  const [existing] = await db.select({ publicId: monitoredPatentsTable.publicId })
    .from(monitoredPatentsTable)
    .where(and(
      eq(monitoredPatentsTable.projectId, project.id),
      eq(monitoredPatentsTable.patentNumber, payload.normalizedPatentNumber),
    ))
    .limit(1);
  if (existing) return void res.status(409).json({ error: "This patent is already being monitored in this project.", patentId: existing.publicId });

  const [patent, insertedClaims] = await db.transaction(async (tx) => {
    const [createdPatent] = await tx.insert(monitoredPatentsTable).values({
      projectId: project.id,
      patentNumber: payload.normalizedPatentNumber,
      title: payload.title,
      applicationNumber: payload.applicationNumber,
      filingDate: payload.filingDate,
      issueDate: payload.issueDate,
      earliestPriorityDate: payload.earliestPriorityDate,
      assignee: payload.assignee,
      inventors: payload.inventors,
      abstract: payload.abstract,
      sourceStatus: payload.sourceStatus,
      patentStatus: payload.patentStatus,
      jurisdiction: payload.jurisdiction,
      sourceUrl: payload.sourceUrl,
      source: payload.source,
      sourceIdentifier: payload.sourceIdentifier,
      retrievalMethod: "AUTOMATIC",
      retrievedAt: payload.retrievedAt ? new Date(payload.retrievedAt) : new Date(),
      verificationStatus: "PENDING",
      monitoringActive: true,
      createdById: req.portalUser!.id,
    }).returning();
    const createdClaims = claims.length
      ? await tx.insert(patentClaimsTable).values(claims.map((claim) => ({
          patentId: createdPatent.id,
          claimNumber: claim.claimNumber,
          version: 1,
          claimText: claim.claimText,
          claimType: claim.claimType,
          dependsOnClaimNumber: claim.dependsOnClaimNumber,
          source: payload.source,
          sourceIdentifier: payload.sourceIdentifier,
          retrievedAt: payload.retrievedAt ? new Date(payload.retrievedAt) : new Date(),
          verificationStatus: "PENDING" as const,
          selectedForMonitoring: selectedClaimNumbers.has(claim.claimNumber),
          createdById: req.portalUser!.id,
        }))).returning()
      : [];
    await tx.update(patentImportDraftsTable).set({ status: "COMMITTED" }).where(eq(patentImportDraftsTable.id, draft.id));
    return [createdPatent, createdClaims] as const;
  });
  res.status(201).json({
    patent: serializePatent(patent, project.publicId, insertedClaims),
  });
});

router.get("/portal/projects/:id/workspace", async (req, res) => {
  const projectPublicId = publicIdOf(req.params.id);
  const project = projectPublicId ? await accessibleProject(req.portalUser!, projectPublicId) : null;
  if (!project) return void res.status(404).json({ error: "Project not found." });
  const projectId = project.id;

  const [aiConfig] = await db.select().from(projectAiConfigsTable).where(eq(projectAiConfigsTable.projectId, projectId)).limit(1);
  const includeArchived = req.query.includeArchived === "true" && limitationEditor(req.portalUser!);
  const patents = await db.select().from(monitoredPatentsTable).where(and(
    eq(monitoredPatentsTable.projectId, projectId),
    ...(includeArchived ? [] : [isNull(monitoredPatentsTable.archivedAt)]),
  )).orderBy(asc(monitoredPatentsTable.patentNumber));
  const claims = patents.length
    ? await db.select().from(patentClaimsTable).where(inArray(patentClaimsTable.patentId, patents.map((item) => item.id))).orderBy(asc(patentClaimsTable.claimNumber), desc(patentClaimsTable.version))
    : [];
  const citationRows = patents.length
    ? await db.select().from(patentForwardCitationsTable).where(inArray(patentForwardCitationsTable.patentId, patents.map((item) => item.id)))
    : [];
  const citationsByPatent = new Map(citationRows.map((row) => [row.patentId, row]));
  const itemFilter = req.portalUser!.role === "CLIENT"
    ? and(eq(projectWorkspaceItemsTable.projectId, projectId), ne(projectWorkspaceItemsTable.classification, "ATTORNEY_WORK_PRODUCT"))
    : eq(projectWorkspaceItemsTable.projectId, projectId);
  const workspaceItems = await db.select().from(projectWorkspaceItemsTable).where(itemFilter).orderBy(desc(projectWorkspaceItemsTable.createdAt));
  const analysisRuns = await db.select().from(analysisRunsTable).where(eq(analysisRunsTable.projectId, projectId)).orderBy(desc(analysisRunsTable.createdAt));
  const reviews = analysisRuns.length
    ? await db.select().from(analysisReviewsTable).where(inArray(analysisReviewsTable.analysisRunId, analysisRuns.map((run) => run.id))).orderBy(asc(analysisReviewsTable.createdAt))
    : [];
  const reviewerIds = [...new Set(reviews.map((review) => review.reviewerId))];
  const reviewers = reviewerIds.length
    ? await db.select({ id: portalUsersTable.id, role: portalUsersTable.role }).from(portalUsersTable).where(inArray(portalUsersTable.id, reviewerIds))
    : [];
  const visibleAnalysisRuns = req.portalUser!.role === "CLIENT"
    ? analysisRuns.filter((run) => clientCanViewAnalysisRun(
        run,
        reviews.filter((review) => review.analysisRunId === run.id),
        reviewers,
      ))
    : analysisRuns;
  const visibleReviews = req.portalUser!.role === "CLIENT"
    ? reviews.filter((review) => review.classification !== "ATTORNEY_WORK_PRODUCT")
    : reviews;
  const patentsById = new Map(patents.map((patent) => [patent.id, patent.publicId]));
  const claimsById = new Map(claims.map((claim) => [claim.id, claim.publicId]));
  const attorneyNotes = req.portalUser!.role === "CLIENT"
    ? new Map<number, AttorneyNoteView>()
    : await loadAttorneyNotes(patents.map((patent) => patent.id));
  const { client, tool } = await projectRelations(project);
  res.json({
    project: await serializeProject(project),
    tool: serializeTool(tool),
    client: serializeClient(client),
    aiConfig: {
      projectId: project.publicId,
      selectedProvider: effectiveProjectAiProvider(aiConfig?.selectedProvider, isAzureConfigured()),
      allowedProviders: aiConfig?.allowedProviders ?? (isAzureConfigured() ? ["ZK_MANAGED_AI", "MANUAL"] : ["MANUAL"]),
      connected: isAzureConfigured(),
      currentOverviewPromptVersion: OVERVIEW_PROMPT_VERSION,
      currentMetricsPromptVersion: METRICS_PROMPT_VERSION,
    },
    patents: patents.map((patent) => serializePatent(patent, project.publicId, claims.filter((claim) => claim.patentId === patent.id), attorneyNotes.get(patent.id), citationsByPatent.get(patent.id), visibleAnalysisRuns.filter((run) => run.patentId === patent.id))),
    workspaceItems: workspaceItems.map((item) => serializeWorkspaceItem(item, project.publicId)),
    analysisRuns: visibleAnalysisRuns.map((run) => serializeRun(run, project.publicId, patentsById, claimsById, visibleReviews.filter((review) => review.analysisRunId === run.id))),
  });
});

router.get("/portal/patents/:id", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.id);
  const patent = patentPublicId ? await patentProject(req.portalUser!, patentPublicId) : null;
  if (!patent) return void res.status(404).json({ error: "Patent not found." });
  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, patent.projectId)).limit(1);
  if (!project) return void res.status(404).json({ error: "Patent project not found." });
  const claims = await db.select().from(patentClaimsTable)
    .where(eq(patentClaimsTable.patentId, patent.id))
    .orderBy(asc(patentClaimsTable.claimNumber), desc(patentClaimsTable.version));
  const [citations] = await db.select().from(patentForwardCitationsTable)
    .where(eq(patentForwardCitationsTable.patentId, patent.id)).limit(1);
  const runs = await db.select().from(analysisRunsTable)
    .where(and(eq(analysisRunsTable.projectId, project.id), eq(analysisRunsTable.patentId, patent.id)))
    .orderBy(desc(analysisRunsTable.createdAt));
  const reviews = runs.length
    ? await db.select().from(analysisReviewsTable).where(inArray(analysisReviewsTable.analysisRunId, runs.map((run) => run.id))).orderBy(asc(analysisReviewsTable.createdAt))
    : [];
  const reviewerIds = [...new Set(reviews.map((review) => review.reviewerId))];
  const reviewers = reviewerIds.length
    ? await db.select({ id: portalUsersTable.id, role: portalUsersTable.role }).from(portalUsersTable).where(inArray(portalUsersTable.id, reviewerIds))
    : [];
  const visibleRuns = req.portalUser!.role === "CLIENT"
    ? runs.filter((run) => clientCanViewAnalysisRun(
        run,
        reviews.filter((review) => review.analysisRunId === run.id),
        reviewers,
      ))
    : runs;
  const visibleReviews = req.portalUser!.role === "CLIENT"
    ? reviews.filter((review) => review.classification !== "ATTORNEY_WORK_PRODUCT")
    : reviews;
  const patentsById = new Map([[patent.id, patent.publicId]]);
  const claimsById = new Map(claims.map((claim) => [claim.id, claim.publicId]));
  const attorneyNotes = req.portalUser!.role === "CLIENT"
    ? new Map<number, AttorneyNoteView>()
    : await loadAttorneyNotes([patent.id]);
  const { client, tool } = await projectRelations(project);
  res.json({
    patent: serializePatent(patent, project.publicId, claims, attorneyNotes.get(patent.id), citations, visibleRuns),
    citingPatents: citations?.citingPatents ?? [],
    project: await serializeProject(project),
    client: serializeClient(client),
    tool: serializeTool(tool),
    analysisRuns: visibleRuns.map((run) => serializeRun(run, project.publicId, patentsById, claimsById, visibleReviews.filter((review) => review.analysisRunId === run.id))),
  });
});

router.get("/portal/patents/:patentId/claims/:claimId/analysis", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.patentId);
  const claimPublicId = publicIdOf(req.params.claimId);
  const context = patentPublicId && claimPublicId
    ? await patentClaimContext(req.portalUser!, patentPublicId, claimPublicId)
    : null;
  if (!context) return void res.status(404).json({ error: "Claim not found." });
  res.json(await limitationAnalysisData(context, req.portalUser!));
});

router.post("/portal/patents/:patentId/claims/:claimId/limitations", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.patentId);
  const claimPublicId = publicIdOf(req.params.claimId);
  const context = patentPublicId && claimPublicId
    ? await patentClaimContext(req.portalUser!, patentPublicId, claimPublicId)
    : null;
  if (!context) return void res.status(404).json({ error: "Claim not found." });
  if (!limitationEditor(req.portalUser!)) return void res.status(403).json({ error: "Only attorneys and administrators may edit claim limitations." });
  const limitationText = text(req.body?.limitationText);
  if (!limitationText) return void res.status(400).json({ error: "Limitation text is required." });

  try {
    const created = await db.transaction(async (tx) => {
      const structure = await ensureLimitationStructure(tx, context.claim.id, req.portalUser!.id);
      const active = await demoteLimitationStructure(tx, structure, req.portalUser!.id);
      const sequence = validId(Number(req.body?.sequence)) ? Number(req.body.sequence) : active.length + 1;
      const identifier = text(req.body?.identifier) || defaultLimitationIdentifier(context.claim.claimNumber, sequence);
      if (active.some((item: typeof claimLimitationsTable.$inferSelect) => item.identifier === identifier)) {
        throw new Error("A limitation with this identifier already exists.");
      }
      const [limitation] = await tx.insert(claimLimitationsTable).values({
        structureId: structure.id,
        sequence,
        identifier,
        limitationText,
        creationMethod: "MANUAL",
        verificationStatus: "DRAFT",
        createdById: req.portalUser!.id,
        updatedById: req.portalUser!.id,
      }).returning();
      await writeLimitationHistory(tx, limitation, "CREATED", req.portalUser!.id);
      return limitation;
    }).catch((error) => {
      if (error instanceof Error && error.message.includes("already exists")) return null;
      throw error;
    });
    if (!created) return void res.status(409).json({ error: "A limitation with this identifier already exists." });
    const latest = await limitationAnalysisData(context, req.portalUser!);
    res.status(201).json({ limitation: serializeLimitation(created), analysis: latest });
  } catch (error) {
    logger.error({
      err: error,
      route: "create_claim_limitation",
      patentId: context.patent.publicId,
      claimId: context.claim.publicId,
      actorId: req.portalUser!.id,
    }, "Claim limitation creation failed");
    res.status(500).json({ error: "The limitation could not be saved. Try again or contact an administrator." });
  }
});

router.patch("/portal/patents/:patentId/claims/:claimId/limitations/:limitationId", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.patentId);
  const claimPublicId = publicIdOf(req.params.claimId);
  const limitationPublicId = publicIdOf(req.params.limitationId);
  const context = patentPublicId && claimPublicId
    ? await patentClaimContext(req.portalUser!, patentPublicId, claimPublicId)
    : null;
  if (!context || !limitationPublicId) return void res.status(404).json({ error: "Claim limitation not found." });
  if (!limitationEditor(req.portalUser!)) return void res.status(403).json({ error: "Only attorneys and administrators may edit claim limitations." });

  const updated = await db.transaction(async (tx) => {
    const [structure] = await tx.select().from(claimLimitationStructuresTable)
      .where(eq(claimLimitationStructuresTable.claimVersionId, context.claim.id)).limit(1);
    const [current] = structure
      ? await tx.select().from(claimLimitationsTable).where(and(
          eq(claimLimitationsTable.publicId, limitationPublicId),
          eq(claimLimitationsTable.structureId, structure.id),
          isNull(claimLimitationsTable.deletedAt),
        )).limit(1)
      : [];
    if (!structure || !current) return null;
    const nextText = req.body?.limitationText === undefined ? current.limitationText : text(req.body.limitationText);
    const nextIdentifier = req.body?.identifier === undefined ? current.identifier : text(req.body.identifier);
    const nextSequence = req.body?.sequence === undefined ? current.sequence : Number(req.body.sequence);
    if (!nextText || !nextIdentifier || !validId(nextSequence)) throw new Error("Limitation text, identifier, and sequence are required.");
    const duplicate = await tx.select().from(claimLimitationsTable).where(and(
      eq(claimLimitationsTable.structureId, structure.id),
      eq(claimLimitationsTable.identifier, nextIdentifier),
      ne(claimLimitationsTable.id, current.id),
      isNull(claimLimitationsTable.deletedAt),
    )).limit(1);
    if (duplicate.length) throw new Error("A limitation with this identifier already exists.");
    await demoteLimitationStructure(tx, structure, req.portalUser!.id);
    const [next] = await tx.update(claimLimitationsTable).set({
      limitationText: nextText,
      identifier: nextIdentifier,
      sequence: nextSequence,
      creationMethod: "MANUAL",
      verificationStatus: "DRAFT",
      verifiedById: null,
      verifiedAt: null,
      updatedById: req.portalUser!.id,
      updatedAt: new Date(),
    }).where(eq(claimLimitationsTable.id, current.id)).returning();
    await writeLimitationHistory(tx, next, "UPDATED", req.portalUser!.id);
    return next;
  }).catch((error) => {
    if (error instanceof Error && /required|already exists/.test(error.message)) return { error: error.message };
    throw error;
  });
  if (!updated) return void res.status(404).json({ error: "Claim limitation not found." });
  if ("error" in updated) return void res.status(400).json({ error: updated.error });
  const latest = await limitationAnalysisData(context, req.portalUser!);
  res.json({ limitation: serializeLimitation(updated), analysis: latest });
});

router.delete("/portal/patents/:patentId/claims/:claimId/limitations/:limitationId", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.patentId);
  const claimPublicId = publicIdOf(req.params.claimId);
  const limitationPublicId = publicIdOf(req.params.limitationId);
  const context = patentPublicId && claimPublicId
    ? await patentClaimContext(req.portalUser!, patentPublicId, claimPublicId)
    : null;
  if (!context || !limitationPublicId) return void res.status(404).json({ error: "Claim limitation not found." });
  if (!limitationEditor(req.portalUser!)) return void res.status(403).json({ error: "Only attorneys and administrators may edit claim limitations." });
  const deleted = await db.transaction(async (tx) => {
    const [structure] = await tx.select().from(claimLimitationStructuresTable)
      .where(eq(claimLimitationStructuresTable.claimVersionId, context.claim.id)).limit(1);
    const [current] = structure
      ? await tx.select().from(claimLimitationsTable).where(and(
          eq(claimLimitationsTable.publicId, limitationPublicId),
          eq(claimLimitationsTable.structureId, structure.id),
          isNull(claimLimitationsTable.deletedAt),
        )).limit(1)
      : [];
    if (!structure || !current) return null;
    await demoteLimitationStructure(tx, structure, req.portalUser!.id);
    const [removed] = await tx.update(claimLimitationsTable).set({
      deletedAt: new Date(),
      deletedById: req.portalUser!.id,
      updatedById: req.portalUser!.id,
      updatedAt: new Date(),
      verificationStatus: "DRAFT",
      verifiedById: null,
      verifiedAt: null,
    }).where(eq(claimLimitationsTable.id, current.id)).returning();
    await writeLimitationHistory(tx, removed, "DELETED", req.portalUser!.id);
    return removed;
  });
  if (!deleted) return void res.status(404).json({ error: "Claim limitation not found." });
  const latest = await limitationAnalysisData(context, req.portalUser!);
  res.json({ deleted: true, analysis: latest });
});

router.post("/portal/patents/:patentId/claims/:claimId/limitations/:limitationId/split", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.patentId);
  const claimPublicId = publicIdOf(req.params.claimId);
  const limitationPublicId = publicIdOf(req.params.limitationId);
  const context = patentPublicId && claimPublicId
    ? await patentClaimContext(req.portalUser!, patentPublicId, claimPublicId)
    : null;
  if (!context || !limitationPublicId) return void res.status(404).json({ error: "Claim limitation not found." });
  if (!limitationEditor(req.portalUser!)) return void res.status(403).json({ error: "Only attorneys and administrators may edit claim limitations." });
  const firstText = text(req.body?.firstText);
  const secondText = text(req.body?.secondText);
  if (!firstText || !secondText) return void res.status(400).json({ error: "Both split limitation texts are required." });

  const split = await db.transaction(async (tx) => {
    const [structure] = await tx.select().from(claimLimitationStructuresTable)
      .where(eq(claimLimitationStructuresTable.claimVersionId, context.claim.id)).limit(1);
    const [current] = structure
      ? await tx.select().from(claimLimitationsTable).where(and(
          eq(claimLimitationsTable.publicId, limitationPublicId),
          eq(claimLimitationsTable.structureId, structure.id),
          isNull(claimLimitationsTable.deletedAt),
        )).limit(1)
      : [];
    if (!structure || !current) return null;
    const active = await demoteLimitationStructure(tx, structure, req.portalUser!.id);
    const following = active.filter((item: typeof claimLimitationsTable.$inferSelect) => item.id !== current.id && item.sequence > current.sequence)
      .sort((a: typeof claimLimitationsTable.$inferSelect, b: typeof claimLimitationsTable.$inferSelect) => b.sequence - a.sequence);
    for (const item of following) {
      const [shifted] = await tx.update(claimLimitationsTable).set({ sequence: item.sequence + 1, updatedById: req.portalUser!.id, updatedAt: new Date() })
        .where(eq(claimLimitationsTable.id, item.id)).returning();
      await writeLimitationHistory(tx, shifted, "REORDERED", req.portalUser!.id);
    }
    const [updated] = await tx.update(claimLimitationsTable).set({
      limitationText: firstText,
      creationMethod: "MANUAL",
      verificationStatus: "DRAFT",
      verifiedById: null,
      verifiedAt: null,
      updatedById: req.portalUser!.id,
      updatedAt: new Date(),
    }).where(eq(claimLimitationsTable.id, current.id)).returning();
    await writeLimitationHistory(tx, updated, "SPLIT", req.portalUser!.id);
    const activeIdentifiers = new Set(active.map((item: typeof claimLimitationsTable.$inferSelect) => item.identifier));
    let identifier = defaultLimitationIdentifier(context.claim.claimNumber, current.sequence + 1);
    if (activeIdentifiers.has(identifier)) identifier = `${identifier}-SPLIT`;
    const [created] = await tx.insert(claimLimitationsTable).values({
      structureId: structure.id,
      sequence: current.sequence + 1,
      identifier,
      limitationText: secondText,
      creationMethod: "MANUAL",
      verificationStatus: "DRAFT",
      createdById: req.portalUser!.id,
      updatedById: req.portalUser!.id,
    }).returning();
    await writeLimitationHistory(tx, created, "SPLIT", req.portalUser!.id);
    return { updated, created };
  });
  if (!split) return void res.status(404).json({ error: "Claim limitation not found." });
  const latest = await limitationAnalysisData(context, req.portalUser!);
  res.json({ limitations: [serializeLimitation(split.updated), serializeLimitation(split.created)], analysis: latest });
});

router.post("/portal/patents/:patentId/claims/:claimId/limitations/:limitationId/merge", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.patentId);
  const claimPublicId = publicIdOf(req.params.claimId);
  const limitationPublicId = publicIdOf(req.params.limitationId);
  const withLimitationPublicId = publicIdOf(req.body?.withLimitationId);
  const context = patentPublicId && claimPublicId
    ? await patentClaimContext(req.portalUser!, patentPublicId, claimPublicId)
    : null;
  if (!context || !limitationPublicId || !withLimitationPublicId) return void res.status(404).json({ error: "Adjacent limitations are required." });
  if (!limitationEditor(req.portalUser!)) return void res.status(403).json({ error: "Only attorneys and administrators may edit claim limitations." });

  const merged = await db.transaction(async (tx) => {
    const [structure] = await tx.select().from(claimLimitationStructuresTable)
      .where(eq(claimLimitationStructuresTable.claimVersionId, context.claim.id)).limit(1);
    const active = structure
      ? await tx.select().from(claimLimitationsTable).where(and(eq(claimLimitationsTable.structureId, structure.id), isNull(claimLimitationsTable.deletedAt)))
      : [];
    const first = active.find((item: typeof claimLimitationsTable.$inferSelect) => item.publicId === limitationPublicId);
    const second = active.find((item: typeof claimLimitationsTable.$inferSelect) => item.publicId === withLimitationPublicId);
    if (!structure || !first || !second || Math.abs(first.sequence - second.sequence) !== 1) return null;
    const lower = first.sequence < second.sequence ? first : second;
    const upper = lower.id === first.id ? second : first;
    await demoteLimitationStructure(tx, structure, req.portalUser!.id);
    const [updated] = await tx.update(claimLimitationsTable).set({
      limitationText: `${lower.limitationText}\n\n${upper.limitationText}`,
      creationMethod: "MANUAL",
      verificationStatus: "DRAFT",
      verifiedById: null,
      verifiedAt: null,
      updatedById: req.portalUser!.id,
      updatedAt: new Date(),
    }).where(eq(claimLimitationsTable.id, lower.id)).returning();
    await writeLimitationHistory(tx, updated, "MERGED", req.portalUser!.id);
    const [removed] = await tx.update(claimLimitationsTable).set({
      deletedAt: new Date(),
      deletedById: req.portalUser!.id,
      updatedById: req.portalUser!.id,
      updatedAt: new Date(),
      verificationStatus: "DRAFT",
      verifiedById: null,
      verifiedAt: null,
    }).where(eq(claimLimitationsTable.id, upper.id)).returning();
    await writeLimitationHistory(tx, removed, "DELETED", req.portalUser!.id);
    return updated;
  });
  if (!merged) return void res.status(409).json({ error: "Only adjacent active limitations can be merged." });
  const latest = await limitationAnalysisData(context, req.portalUser!);
  res.json({ limitation: serializeLimitation(merged), analysis: latest });
});

router.post("/portal/patents/:patentId/claims/:claimId/limitations/reorder", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.patentId);
  const claimPublicId = publicIdOf(req.params.claimId);
  const context = patentPublicId && claimPublicId
    ? await patentClaimContext(req.portalUser!, patentPublicId, claimPublicId)
    : null;
  if (!context) return void res.status(404).json({ error: "Claim not found." });
  if (!limitationEditor(req.portalUser!)) return void res.status(403).json({ error: "Only attorneys and administrators may edit claim limitations." });
  const limitationIds = Array.isArray(req.body?.limitationIds)
    ? req.body.limitationIds.filter((value: unknown): value is string => publicIdOf(value) !== "")
    : [];
  const reordered = await db.transaction(async (tx) => {
    const [structure] = await tx.select().from(claimLimitationStructuresTable)
      .where(eq(claimLimitationStructuresTable.claimVersionId, context.claim.id)).limit(1);
    const active = structure
      ? await tx.select().from(claimLimitationsTable).where(and(eq(claimLimitationsTable.structureId, structure.id), isNull(claimLimitationsTable.deletedAt)))
      : [];
    const activeById = new Map(active.map((item: typeof claimLimitationsTable.$inferSelect) => [item.publicId, item]));
    if (!structure || limitationIds.length !== active.length || new Set(limitationIds).size !== active.length || limitationIds.some((id: string) => !activeById.has(id))) return null;
    await demoteLimitationStructure(tx, structure, req.portalUser!.id);
    const next = [];
    for (const [index, publicId] of limitationIds.entries()) {
      const current = activeById.get(publicId)!;
      const [updated] = await tx.update(claimLimitationsTable).set({
        sequence: index + 1,
        updatedById: req.portalUser!.id,
        updatedAt: new Date(),
      }).where(eq(claimLimitationsTable.id, current.id)).returning();
      await writeLimitationHistory(tx, updated, "REORDERED", req.portalUser!.id);
      next.push(updated);
    }
    return next;
  });
  if (!reordered) return void res.status(400).json({ error: "The reorder list must contain every active limitation exactly once." });
  const latest = await limitationAnalysisData(context, req.portalUser!);
  res.json({ limitations: reordered.map(serializeLimitation), analysis: latest });
});

router.post("/portal/patents/:patentId/claims/:claimId/limitations/verify", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.patentId);
  const claimPublicId = publicIdOf(req.params.claimId);
  const context = patentPublicId && claimPublicId
    ? await patentClaimContext(req.portalUser!, patentPublicId, claimPublicId)
    : null;
  if (!context) return void res.status(404).json({ error: "Claim not found." });
  if (!limitationEditor(req.portalUser!)) return void res.status(403).json({ error: "Only attorneys and administrators may verify claim limitations." });
  const verified = await db.transaction(async (tx) => {
    const [structure] = await tx.select().from(claimLimitationStructuresTable)
      .where(eq(claimLimitationStructuresTable.claimVersionId, context.claim.id)).limit(1);
    const active = structure
      ? await tx.select().from(claimLimitationsTable).where(and(eq(claimLimitationsTable.structureId, structure.id), isNull(claimLimitationsTable.deletedAt)))
      : [];
    if (!structure || !active.length) return null;
    const verifiedAt = new Date();
    await tx.update(claimLimitationStructuresTable).set({
      state: "VERIFIED",
      verifiedById: req.portalUser!.id,
      verifiedAt,
      updatedAt: verifiedAt,
    }).where(eq(claimLimitationStructuresTable.id, structure.id));
    const next = [];
    for (const limitation of active) {
      const [updated] = await tx.update(claimLimitationsTable).set({
        verificationStatus: "VERIFIED",
        verifiedById: req.portalUser!.id,
        verifiedAt,
        updatedById: req.portalUser!.id,
        updatedAt: verifiedAt,
      }).where(eq(claimLimitationsTable.id, limitation.id)).returning();
      await writeLimitationHistory(tx, updated, "VERIFIED", req.portalUser!.id);
      next.push(updated);
    }
    return next;
  });
  if (!verified) return void res.status(400).json({ error: "Add at least one limitation before verifying the structure." });
  const latest = await limitationAnalysisData(context, req.portalUser!);
  res.json({ limitations: verified.map(serializeLimitation), analysis: latest });
});

router.post("/portal/patents/:id/refresh", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.id);
  const patent = patentPublicId ? await patentProject(req.portalUser!, patentPublicId) : null;
  if (!patent) return void res.status(404).json({ error: "Patent not found." });

  let payload: PatentImportPayload;
  try {
    payload = await retrievePatent(patent.patentNumber);
  } catch (error) {
    return void res.status(error instanceof Error && "status" in error ? Number((error as { status?: unknown }).status) || 502 : 502).json({
      error: error instanceof Error ? error.message : "USPTO refresh failed.",
    });
  }
  if (payload.errors.length || !payload.title || !payload.claims.length) {
    return void res.status(422).json({
      error: "USPTO refresh was incomplete. Existing claim versions were not changed.",
      details: payload.errors,
    });
  }

  const existingClaims = await db.select().from(patentClaimsTable).where(eq(patentClaimsTable.patentId, patent.id));
  const refreshPlan = planClaimRefresh(existingClaims, payload.claims, {
    patentId: patent.id,
    source: payload.source,
    sourceIdentifier: payload.sourceIdentifier,
    retrievedAt: payload.retrievedAt ? new Date(payload.retrievedAt) : new Date(),
    createdById: req.portalUser!.id,
  });
  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, patent.projectId)).limit(1);
  if (!project) return void res.status(404).json({ error: "Patent project not found." });

  const [updatedPatent, refreshedClaims] = await db.transaction(async (tx) => {
    const [updated] = await tx.update(monitoredPatentsTable).set({
      title: patent.verificationStatus === "MANUALLY_CORRECTED" ? patent.title : payload.title,
      applicationNumber: payload.applicationNumber,
      filingDate: payload.filingDate,
      issueDate: payload.issueDate,
      earliestPriorityDate: payload.earliestPriorityDate,
      assignee: payload.assignee,
      inventors: payload.inventors,
      abstract: payload.abstract,
      sourceStatus: payload.sourceStatus,
      patentStatus: payload.patentStatus,
      source: payload.source,
      sourceIdentifier: payload.sourceIdentifier,
      sourceUrl: payload.sourceUrl,
      retrievalMethod: "AUTOMATIC_REFRESH",
      retrievedAt: payload.retrievedAt ? new Date(payload.retrievedAt) : new Date(),
      verificationStatus: patent.verificationStatus === "MANUALLY_CORRECTED" ? "MANUALLY_CORRECTED" : "PENDING",
    }).where(eq(monitoredPatentsTable.id, patent.id)).returning();
    const inserted = await tx.insert(patentClaimsTable).values(refreshPlan.newVersions).returning();
    return [updated, inserted] as const;
  });

  res.json({ patent: serializePatent(updatedPatent, project.publicId, [...refreshPlan.priorVersions, ...refreshedClaims]) });
});

router.patch("/portal/patents/:id/monitoring", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.id);
  const patent = patentPublicId ? await patentProject(req.portalUser!, patentPublicId) : null;
  if (!patent) return void res.status(404).json({ error: "Patent not found." });
  if (!limitationEditor(req.portalUser!)) return void res.status(403).json({ error: "Only attorneys and administrators may change monitoring state." });
  if (typeof req.body?.active !== "boolean") return void res.status(400).json({ error: "Monitoring active state is required." });
  const [updated] = await db.update(monitoredPatentsTable)
    .set({ monitoringActive: req.body.active })
    .where(eq(monitoredPatentsTable.id, patent.id))
    .returning();
  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, updated.projectId)).limit(1);
  res.json({ patent: serializePatent(updated, project!.publicId, []) });
});

router.patch("/portal/projects/:id/patents/bulk", async (req, res) => {
  const projectPublicId = publicIdOf(req.params.id);
  const project = projectPublicId ? await accessibleProject(req.portalUser!, projectPublicId) : null;
  if (!project) return void res.status(404).json({ error: "Project not found." });
  if (!limitationEditor(req.portalUser!)) {
    return void res.status(403).json({ error: "Only attorneys and administrators may update patent portfolio settings." });
  }

  const rawPatentIds = req.body?.patentIds;
  if (!Array.isArray(rawPatentIds) || rawPatentIds.length === 0) {
    return void res.status(400).json({ error: "At least one patent is required." });
  }
  const parsedPatentIds = rawPatentIds.map(publicIdOf);
  if (parsedPatentIds.some((id) => !id)) {
    return void res.status(400).json({ error: "Every patent ID must be valid." });
  }
  const patentPublicIds = [...new Set(parsedPatentIds)];

  const hasMonitoringUpdate = req.body?.monitoringActive !== undefined;
  if (hasMonitoringUpdate && typeof req.body.monitoringActive !== "boolean") {
    return void res.status(400).json({ error: "Monitoring active state must be a boolean." });
  }
  const hasRecommendationUpdate = req.body?.recommendation !== undefined;
  const nextRecommendation = hasRecommendationUpdate
    ? patentRecommendation(req.body.recommendation)
    : null;
  if (hasRecommendationUpdate && !nextRecommendation) {
    return void res.status(400).json({ error: "A valid portfolio recommendation is required." });
  }
  if (!hasMonitoringUpdate && !hasRecommendationUpdate) {
    return void res.status(400).json({ error: "Provide a monitoring state or recommendation to update." });
  }

  const updates: Partial<typeof monitoredPatentsTable.$inferInsert> = {};
  if (hasMonitoringUpdate) updates.monitoringActive = req.body.monitoringActive;
  if (nextRecommendation) updates.recommendation = nextRecommendation;

  const updatedPatents = await db.transaction(async (tx) => {
    const matches = await tx.select({ publicId: monitoredPatentsTable.publicId })
      .from(monitoredPatentsTable)
      .where(and(
        eq(monitoredPatentsTable.projectId, project.id),
        inArray(monitoredPatentsTable.publicId, patentPublicIds),
      ));
    if (matches.length !== patentPublicIds.length) return null;

    return tx.update(monitoredPatentsTable)
      .set(updates)
      .where(and(
        eq(monitoredPatentsTable.projectId, project.id),
        inArray(monitoredPatentsTable.publicId, patentPublicIds),
      ))
      .returning({ publicId: monitoredPatentsTable.publicId });
  });
  if (!updatedPatents) return void res.status(404).json({ error: "One or more patents were not found in this project." });
  res.json({ updatedCount: updatedPatents.length });
});

router.delete("/portal/projects/:id/patents/bulk", async (req, res) => {
  const projectPublicId = publicIdOf(req.params.id);
  const project = projectPublicId ? await accessibleProject(req.portalUser!, projectPublicId) : null;
  if (!project) {
    res.status(404).json({ error: "Project not found." });
    return;
  }
  if (!limitationEditor(req.portalUser!)) {
    res.status(403).json({ error: "Only attorneys and administrators may delete patent records." });
    return;
  }

  const rawPatentIds = req.body?.patentIds;
  if (!Array.isArray(rawPatentIds) || rawPatentIds.length === 0 || rawPatentIds.length > 500) {
    res.status(400).json({ error: "Provide between 1 and 500 patent IDs to delete." });
    return;
  }
  const parsedPatentIds = rawPatentIds.map(publicIdOf);
  if (parsedPatentIds.some((id) => !id)) {
    res.status(400).json({ error: "Every patent ID must be valid." });
    return;
  }
  const patentPublicIds = [...new Set(parsedPatentIds)];
  if (patentPublicIds.length !== parsedPatentIds.length) {
    res.status(400).json({ error: "Duplicate patent IDs are not allowed." });
    return;
  }

  const deletedPatents = await db.transaction(async (tx) => {
    const matches = await tx.select({ publicId: monitoredPatentsTable.publicId })
      .from(monitoredPatentsTable)
      .where(and(
        eq(monitoredPatentsTable.projectId, project.id),
        inArray(monitoredPatentsTable.publicId, patentPublicIds),
      ));
    if (matches.length !== patentPublicIds.length) return null;
    return tx.delete(monitoredPatentsTable)
      .where(and(
        eq(monitoredPatentsTable.projectId, project.id),
        inArray(monitoredPatentsTable.publicId, patentPublicIds),
      ))
      .returning({ publicId: monitoredPatentsTable.publicId });
  });
  if (!deletedPatents) {
    res.status(404).json({ error: "One or more patents were not found in this project." });
    return;
  }
  res.json({ deletedCount: deletedPatents.length });
});

router.patch("/portal/patents/:id/attorney-notes", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.id);
  const patent = patentPublicId ? await patentProject(req.portalUser!, patentPublicId) : null;
  if (!patent) return void res.status(404).json({ error: "Patent not found." });
  if (!limitationEditor(req.portalUser!)) return void res.status(403).json({ error: "Only attorneys and administrators may edit attorney notes." });
  if (typeof req.body?.notes !== "string") return void res.status(400).json({ error: "Attorney notes are required." });
  const notes = req.body.notes.trim();
  if (notes.length > 20000) return void res.status(400).json({ error: "Attorney notes must be 20,000 characters or fewer." });

  await db.transaction(async (tx) => {
    const [existing] = await tx.select().from(patentAttorneyNotesTable)
      .where(eq(patentAttorneyNotesTable.patentId, patent.id))
      .limit(1);
    if (existing) {
      const [updated] = await tx.update(patentAttorneyNotesTable).set({
        notes,
        updatedById: req.portalUser!.id,
        updatedAt: new Date(),
      }).where(eq(patentAttorneyNotesTable.id, existing.id)).returning();
      await tx.insert(patentAttorneyNoteHistoryTable).values({
        noteId: updated.id,
        notes: updated.notes,
        actorId: req.portalUser!.id,
      });
    } else if (notes) {
      const [created] = await tx.insert(patentAttorneyNotesTable).values({
        patentId: patent.id,
        notes,
        createdById: req.portalUser!.id,
        updatedById: req.portalUser!.id,
      }).returning();
      await tx.insert(patentAttorneyNoteHistoryTable).values({
        noteId: created.id,
        notes: created.notes,
        actorId: req.portalUser!.id,
      });
    }
  });

  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, patent.projectId)).limit(1);
  const note = (await loadAttorneyNotes([patent.id])).get(patent.id);
  res.json({ patent: serializePatent(patent, project!.publicId, [], note) });
});

router.patch("/portal/patents/:id/claims/monitoring-selection", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.id);
  const patent = patentPublicId ? await patentProject(req.portalUser!, patentPublicId) : null;
  if (!patent) return void res.status(404).json({ error: "Patent not found." });
  if (!limitationEditor(req.portalUser!)) return void res.status(403).json({ error: "Only attorneys and administrators may change monitored claims." });
  if (!Array.isArray(req.body?.selectedClaimNumbers)) return void res.status(400).json({ error: "Selected claim numbers are required." });

  const selectedClaimNumbers: Set<string> = new Set(
    req.body.selectedClaimNumbers.filter((value: unknown): value is string => typeof value === "string" && value.trim().length > 0).map((value: string) => value.trim()),
  );
  const existingClaims = await db.select().from(patentClaimsTable).where(eq(patentClaimsTable.patentId, patent.id));
  const latestByNumber = new Map<string, typeof patentClaimsTable.$inferSelect>();
  for (const claim of existingClaims) {
    const current = latestByNumber.get(claim.claimNumber);
    if (!current || claim.version > current.version) latestByNumber.set(claim.claimNumber, claim);
  }
  const availableClaims = [...latestByNumber.values()];
  if (availableClaims.length && !availableClaims.some((claim) => selectedClaimNumbers.has(claim.claimNumber))) {
    return void res.status(400).json({ error: "Select at least one claim for monitoring." });
  }
  if ([...selectedClaimNumbers].some((claimNumber) => {
    return !latestByNumber.has(claimNumber);
  })) {
    return void res.status(400).json({ error: "One or more selected claims do not belong to this patent." });
  }

  await db.transaction(async (tx) => {
    for (const claim of latestByNumber.values()) {
      await tx.update(patentClaimsTable)
        .set({ selectedForMonitoring: selectedClaimNumbers.has(claim.claimNumber) })
        .where(eq(patentClaimsTable.id, claim.id));
    }
  });
  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, patent.projectId)).limit(1);
  const updatedClaims = await db.select().from(patentClaimsTable)
    .where(eq(patentClaimsTable.patentId, patent.id))
    .orderBy(asc(patentClaimsTable.claimNumber), desc(patentClaimsTable.version));
  res.json({ patent: serializePatent(patent, project!.publicId, updatedClaims) });
});

router.patch("/portal/patents/:id/archive", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.id);
  const patent = patentPublicId ? await patentProject(req.portalUser!, patentPublicId) : null;
  if (!patent) return void res.status(404).json({ error: "Patent not found." });
  if (!limitationEditor(req.portalUser!)) return void res.status(403).json({ error: "Only attorneys and administrators may archive patents." });
  if (typeof req.body?.archived !== "boolean") return void res.status(400).json({ error: "Archived state is required." });

  const [updated] = await db.update(monitoredPatentsTable).set({
    archivedAt: req.body.archived ? new Date() : null,
    archivedById: req.body.archived ? req.portalUser!.id : null,
  }).where(eq(monitoredPatentsTable.id, patent.id)).returning();
  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, updated.projectId)).limit(1);
  res.json({ patent: serializePatent(updated, project!.publicId, []) });
});

router.post("/portal/projects/:id/patents", async (req, res) => {
  const projectPublicId = publicIdOf(req.params.id);
  const project = projectPublicId ? await accessibleProject(req.portalUser!, projectPublicId) : null;
  const patentNumber = normalizePatentNumbers(text(req.body?.patentNumber))[0] ?? "";
  const title = text(req.body?.title);
  if (!project) return void res.status(404).json({ error: "Project not found." });
  if (req.portalUser!.role === "CLIENT") return void res.status(403).json({ error: "Manual patent correction requires an attorney or administrator." });
  if (!patentNumber || !title) return void res.status(400).json({ error: "Patent number and title are required." });
  const [existing] = await db.select({ publicId: monitoredPatentsTable.publicId })
    .from(monitoredPatentsTable)
    .where(and(eq(monitoredPatentsTable.projectId, project.id), eq(monitoredPatentsTable.patentNumber, patentNumber)))
    .limit(1);
  if (existing) return void res.status(409).json({ error: "This patent is already being monitored in this project.", patentId: existing.publicId });
  const manualClaims = Array.isArray(req.body?.claims) ? req.body.claims : [];
  const [patent, claims] = await db.transaction(async (tx) => {
    const [createdPatent] = await tx.insert(monitoredPatentsTable).values({
      projectId: project.id,
      patentNumber,
      title,
      applicationNumber: text(req.body?.applicationNumber) || null,
      filingDate: text(req.body?.filingDate) || null,
      issueDate: text(req.body?.issueDate) || null,
      earliestPriorityDate: text(req.body?.earliestPriorityDate) || null,
      assignee: text(req.body?.assignee) || null,
      inventors: Array.isArray(req.body?.inventors) ? req.body.inventors.filter((item: unknown): item is string => typeof item === "string") : [],
      abstract: text(req.body?.abstract) || null,
      sourceStatus: text(req.body?.sourceStatus) || null,
      patentStatus: text(req.body?.patentStatus) || "MANUALLY_ENTERED",
      jurisdiction: text(req.body?.jurisdiction) || "US",
      sourceUrl: text(req.body?.sourceUrl) || null,
      source: "MANUAL",
      sourceIdentifier: patentNumber,
      retrievalMethod: "MANUAL",
      verificationStatus: "MANUALLY_CORRECTED",
      monitoringActive: true,
      createdById: req.portalUser!.id,
    }).returning();
    const createdClaims = manualClaims.length
      ? await tx.insert(patentClaimsTable).values(manualClaims
          .filter((claim: unknown) => {
            const item = claim as Record<string, unknown>;
            return text(item.claimNumber) && text(item.claimText);
          })
          .map((claim: unknown) => {
            const item = claim as Record<string, unknown>;
            const claimType = item.claimType === "INDEPENDENT" || item.claimType === "DEPENDENT" ? item.claimType : "UNKNOWN";
            return {
              patentId: createdPatent.id,
              claimNumber: text(item.claimNumber),
              claimText: text(item.claimText),
              claimType,
              dependsOnClaimNumber: text(item.dependsOnClaimNumber) || null,
              source: "MANUAL",
              sourceIdentifier: patentNumber,
              verificationStatus: "MANUALLY_CORRECTED" as const,
              selectedForMonitoring: item.selectedForMonitoring === true,
              createdById: req.portalUser!.id,
            };
          })).returning()
      : [];
    return [createdPatent, createdClaims] as const;
  });
  res.status(201).json({ patent: serializePatent(patent, project.publicId, claims) });
});

router.post("/portal/patents/:id/claims", async (req, res) => {
  const patentPublicId = publicIdOf(req.params.id);
  const patent = patentPublicId ? await patentProject(req.portalUser!, patentPublicId) : null;
  const claimNumber = text(req.body?.claimNumber);
  const claimText = text(req.body?.claimText);
  const version = Number(req.body?.version ?? 1);
  if (!patent) return void res.status(404).json({ error: "Patent not found." });
  if (!claimNumber || !claimText || !validId(version)) return void res.status(400).json({ error: "Claim number, text, and a positive version are required." });
  const [claim] = await db.insert(patentClaimsTable).values({
    patentId: patent.id,
    claimNumber,
    claimText,
    version,
    claimType: req.body?.claimType === "INDEPENDENT" || req.body?.claimType === "DEPENDENT" ? req.body.claimType : "UNKNOWN",
    dependsOnClaimNumber: text(req.body?.dependsOnClaimNumber) || null,
    source: "MANUAL",
    sourceIdentifier: patent.patentNumber,
    verificationStatus: "MANUALLY_CORRECTED",
    selectedForMonitoring: req.body?.selectedForMonitoring === true,
    createdById: req.portalUser!.id,
  }).returning();
  res.status(201).json({ claim: serializeClaim(claim, patent.publicId) });
});

router.post("/portal/projects/:id/workspace-items", async (req, res) => {
  const projectPublicId = publicIdOf(req.params.id);
  const project = projectPublicId ? await accessibleProject(req.portalUser!, projectPublicId) : null;
  const nextClassification = classification(req.body?.classification);
  if (!project) return void res.status(404).json({ error: "Project not found." });
  if (!text(req.body?.title) || !text(req.body?.itemType) || !nextClassification) return void res.status(400).json({ error: "Title, item type, and classification are required." });
  if (req.portalUser!.role === "CLIENT" && nextClassification === "ATTORNEY_WORK_PRODUCT") {
    return void res.status(403).json({ error: "Clients cannot create attorney work product." });
  }
  const [item] = await db.insert(projectWorkspaceItemsTable).values({
    projectId: project.id,
    title: text(req.body.title),
    itemType: text(req.body.itemType),
    content: typeof req.body?.content === "string" ? req.body.content : "",
    sourceUrl: text(req.body?.sourceUrl) || null,
    classification: nextClassification,
    createdById: req.portalUser!.id,
  }).returning();
  res.status(201).json({ item: serializeWorkspaceItem(item, project.publicId) });
});

// "/analyses/overview" is kept as an alias for this release.
// "/analyses" runs the overview and then the metrics; the UI calls the two parts separately
// so the overview appears first and each request stays within the time limit.
const ANALYSIS_ROUTES: Array<[string, AnalysisPart]> = [
  ["/portal/patents/:id/analyses", "all"],
  ["/portal/patents/:id/analyses/overview", "overview"],
  ["/portal/patents/:id/analyses/metrics", "metrics"],
];
for (const [path, part] of ANALYSIS_ROUTES) router.post(path, async (req, res) => {
  const patentPublicId = publicIdOf(req.params.id);
  const patent = patentPublicId ? await patentProject(req.portalUser!, patentPublicId) : null;
  if (!patent) return void res.status(404).json({ error: "Patent not found." });

  const [project] = await db.select().from(projectsTable).where(eq(projectsTable.id, patent.projectId)).limit(1);
  if (!project) return void res.status(404).json({ error: "Patent project not found." });
  if (!isAzureConfigured(part === "all" ? undefined : part)) {
    return void res.status(409).json({ error: "AI is not enabled for this project. No data was sent." });
  }

  try {
    const { runs, created, missing } = await createPatentAnalysis({
      patent,
      projectId: project.id,
      createdById: req.portalUser!.id,
      part,
    });
    if (missing.length) req.log.warn({ patentId: patent.publicId, missing }, "Some analysis sections failed validation");
    if (missing.length && !created.length) {
      return void res.status(502).json({
        error: "The AI analysis did not meet the required format. Nothing was saved.",
        code: "ANALYSIS_VALIDATION_FAILED",
      });
    }
    const patentsById = new Map([[patent.id, patent.publicId]]);
    const serialized = Object.values(runs).map((run) => serializeRun(run, project.publicId, patentsById, new Map(), []));
    res.status(created.length ? 201 : 200).json({
      runs: serialized,
      run: serialized.find((run) => run.analysisType === "OVERVIEW"),
      missing,
    });
  } catch (error) {
    if (error instanceof AnalysisBusyError) {
      return void res.status(409).json({ error: error.message, code: "ANALYSIS_IN_PROGRESS" });
    }
    if (error instanceof AzureStructuredOutputError) {
      const known: Partial<Record<typeof error.code, [number, string]>> = {
        AI_NOT_APPROVED: [503, "AI analysis is waiting for approval of the case-law reference pack."],
        AI_PAUSED: [503, "AI temporarily paused."],
        AZURE_NOT_CONFIGURED: [409, "AI is not enabled for this project. No data was sent."],
        AZURE_RATE_LIMITED: [503, "Azure AI is temporarily busy. Please try again shortly."],
      };
      const [status, message] = known[error.code] ?? [502, "The AI analysis could not be generated. Nothing was saved."];
      return void res.status(status).json({ error: message, code: error.code });
    }
    req.log.error({ err: error, route: "patent_analysis", patentId: patent.publicId }, "Patent analysis failed");
    res.status(502).json({ error: "The AI analysis could not be completed.", code: "ANALYSIS_FAILED" });
  }
});

router.post("/portal/projects/:id/analysis-runs", async (req, res) => {
  const projectPublicId = publicIdOf(req.params.id);
  const project = projectPublicId ? await accessibleProject(req.portalUser!, projectPublicId) : null;
  if (!project) return void res.status(404).json({ error: "Project not found." });
  const runErrorStatus = manualAnalysisRunErrorStatus(req.portalUser!.role);
  if (runErrorStatus) return void res.status(runErrorStatus).json({ error: "Clients cannot create analysis runs." });
  const projectId = project.id;
  const [config] = await db.select().from(projectAiConfigsTable).where(eq(projectAiConfigsTable.projectId, projectId)).limit(1);
  if (!manualAnalysisAllowed(config?.selectedProvider)) {
    return void res.status(409).json({ error: "The selected external processing environment is not connected. No data was transferred." });
  }
  const nextTriage = triage(req.body?.triage);
  const summary = text(req.body?.summary);
  if (!nextTriage || !summary) return void res.status(400).json({ error: "Triage and summary are required." });
  const patentPublicId = req.body?.patentId === undefined ? "" : publicIdOf(req.body?.patentId);
  const claimPublicId = req.body?.claimId === undefined ? "" : publicIdOf(req.body?.claimId);
  const [patent] = patentPublicId
    ? await db.select().from(monitoredPatentsTable).where(and(eq(monitoredPatentsTable.publicId, patentPublicId), eq(monitoredPatentsTable.projectId, projectId))).limit(1)
    : [];
  if (req.body?.patentId !== undefined && !patent) return void res.status(404).json({ error: "Patent not found in this project." });
  const [claim] = claimPublicId
    ? await db.select().from(patentClaimsTable).where(eq(patentClaimsTable.publicId, claimPublicId)).limit(1)
    : [];
  if (req.body?.claimId !== undefined && (!claim || !patent || claim.patentId !== patent.id)) {
    return void res.status(404).json({ error: "Claim not found in this project." });
  }
  const [run] = await db.insert(analysisRunsTable).values({
    projectId,
    patentId: patent?.id ?? null,
    claimId: claim?.id ?? null,
    provider: "MANUAL",
    analysisType: "GENERAL",
    triage: nextTriage,
    summary,
    limitationAnalysis: jsonArray(req.body?.limitationAnalysis),
    evidence: jsonArray(req.body?.evidence),
    inputProvenance: jsonObject(req.body?.inputProvenance),
    providerProvenance: { mode: "manual", submittedByRole: req.portalUser!.role },
    createdById: req.portalUser!.id,
  }).returning();
  if (patent) {
    await db.update(monitoredPatentsTable)
      .set({ lastAnalyzedAt: run.createdAt })
      .where(eq(monitoredPatentsTable.id, patent.id));
  }
  res.status(201).json({
    run: serializeRun(
      run,
      project.publicId,
      patent ? new Map([[patent.id, patent.publicId]]) : new Map(),
      claim ? new Map([[claim.id, claim.publicId]]) : new Map(),
      [],
    ),
  });
});

router.post("/portal/analysis-runs/:id/reviews", async (req, res) => {
  const runPublicId = publicIdOf(req.params.id);
  const [run] = runPublicId ? await db.select().from(analysisRunsTable).where(eq(analysisRunsTable.publicId, runPublicId)).limit(1) : [];
  const [project] = run ? await db.select().from(projectsTable).where(eq(projectsTable.id, run.projectId)).limit(1) : [];
  if (!run || !project || !(await accessibleProject(req.portalUser!, project.publicId))) return void res.status(404).json({ error: "Analysis run not found." });
  const status = reviewStatus(req.body?.status);
  if (!status) return void res.status(400).json({ error: "A valid review status is required." });
  if (req.portalUser!.role === "CLIENT" && status !== "CLIENT_REVIEWED") return void res.status(403).json({ error: "Clients may only record client review." });
  const nextClassification: DataClassification = req.portalUser!.role === "CLIENT" ? "CLIENT_CONFIDENTIAL" : "ATTORNEY_WORK_PRODUCT";
  const [review] = await db.transaction(async (tx) => {
    const [createdReview] = await tx.insert(analysisReviewsTable).values({
      analysisRunId: run.id,
      status,
      note: typeof req.body?.note === "string" ? req.body.note : "",
      classification: nextClassification,
      reviewerId: req.portalUser!.id,
    }).returning();
    if (
      (req.portalUser!.role === "ATTORNEY" || req.portalUser!.role === "ADMIN")
      && (status === "ATTORNEY_REVIEWED" || status === "FINAL")
    ) {
      await tx.update(analysisRunsTable).set({ reviewStatus: status }).where(eq(analysisRunsTable.id, run.id));
    }
    return [createdReview];
  });
  res.status(201).json({ review: serializeReview(review, run.publicId) });
});

router.put("/portal/projects/:id/ai-config", requireAdmin, async (req, res) => {
  const projectPublicId = publicIdOf(req.params.id);
  const project = projectPublicId ? await accessibleProject(req.portalUser!, projectPublicId) : null;
  const projectId = project?.id ?? 0;
  const selectedProvider = provider(req.body?.selectedProvider);
  const allowedProviders: AiProcessingProvider[] = Array.isArray(req.body?.allowedProviders)
    ? [...new Set<AiProcessingProvider>(
        req.body.allowedProviders
          .map((item: unknown) => provider(item))
          .filter((item: AiProcessingProvider | null): item is AiProcessingProvider => item !== null),
      )]
    : [];
  if (!project) return void res.status(404).json({ error: "Project not found." });
  if (!selectedProvider || !allowedProviders.includes(selectedProvider) || !allowedProviders.includes("MANUAL")) {
    return void res.status(400).json({ error: "Allowed providers must include MANUAL and the selected provider." });
  }
  const [aiConfig] = await db.insert(projectAiConfigsTable).values({
    projectId,
    selectedProvider,
    allowedProviders,
    updatedById: req.portalUser!.id,
  }).onConflictDoUpdate({
    target: projectAiConfigsTable.projectId,
    set: { selectedProvider, allowedProviders, updatedById: req.portalUser!.id, updatedAt: new Date() },
  }).returning();
  res.json({ aiConfig: { projectId: project.publicId, selectedProvider: aiConfig.selectedProvider, allowedProviders: aiConfig.allowedProviders } });
});

export default router;
