import { existsSync } from "node:fs";
import { resolve } from "node:path";

const localEnvFile = resolve(process.cwd(), "../.env.local");
if (existsSync(localEnvFile)) process.loadEnvFile(localEnvFile);

const args = process.argv.slice(2).filter((arg) => arg !== "--");
const unknown = args.filter((arg) => arg !== "--overview-only" && arg !== "--metrics-only");
if (unknown.length || args.length > 1) {
  console.error("Usage: backfill:patent-analysis [--overview-only | --metrics-only]");
  process.exit(1);
}
const part = args[0] === "--overview-only" ? "overview" : args[0] === "--metrics-only" ? "metrics" : "all";

async function main() {
  const { and, asc, eq, isNull } = await import("drizzle-orm");
  const {
    db,
    pool,
    monitoredPatentsTable,
    portalUsersTable,
  } = await import("@workspace/db");
  const { isAzureConfigured, AzureStructuredOutputError } = await import("./lib/ai/azure-client");
  const { AnalysisBusyError } = await import("./lib/ai/patent-analysis-core");
  const { createPatentAnalysis } = await import("./lib/ai/patent-analysis-service");

  try {
    if (!isAzureConfigured(part === "all" ? undefined : part)) {
      throw new Error("Azure AI is not configured. Set the Azure environment variables before running the backfill.");
    }

    const [admin] = await db.select({ id: portalUsersTable.id }).from(portalUsersTable).where(and(
      eq(portalUsersTable.role, "ADMIN"),
      eq(portalUsersTable.active, true),
      eq(portalUsersTable.status, "ACTIVE"),
    )).orderBy(asc(portalUsersTable.id)).limit(1);
    if (!admin) throw new Error("No active ADMIN user exists to attribute backfilled analysis runs.");

    const patents = await db.select().from(monitoredPatentsTable)
      .where(isNull(monitoredPatentsTable.archivedAt))
      .orderBy(asc(monitoredPatentsTable.projectId), asc(monitoredPatentsTable.id));
    let completed = 0;
    let created = 0;
    let skipped = 0;
    let failed = 0;
    console.log(`Starting analysis backfill (${part}) for ${patents.length} non-archived patents.`);

    for (const patent of patents) {
      try {
        const result = await createPatentAnalysis({
          patent,
          projectId: patent.projectId,
          createdById: admin.id,
          part,
        });
        const position = `(${completed + 1}/${patents.length})`;
        if (result.missing.length) {
          failed += 1;
          console.error(`Incomplete: patent ${patent.patentNumber} ${position}: saved ${result.created.join(", ") || "nothing"}; not analyzed: ${result.missing.join(", ")}.`);
        } else if (result.created.length) {
          created += 1;
          console.log(`Analyzed patent ${patent.patentNumber} ${position}: ${result.created.join(", ")}.`);
        } else {
          skipped += 1;
          console.log(`Already current: patent ${patent.patentNumber} ${position}.`);
        }
      } catch (error) {
        failed += 1;
        if (error instanceof AzureStructuredOutputError && (error.code === "AI_PAUSED" || error.code === "AI_NOT_APPROVED")) {
          console.error(`Stopped at patent ${patent.patentNumber}: ${error.message} Rerun later to continue.`);
          break;
        }
        const reason = error instanceof AzureStructuredOutputError
          ? error.code
          : error instanceof AnalysisBusyError
            ? "ANALYSIS_IN_PROGRESS"
            : error instanceof Error ? error.name : "UNKNOWN";
        console.error(`Failed patent ${patent.patentNumber} (${reason}).`);
      } finally {
        completed += 1;
      }
    }

    console.log(`Analysis backfill finished: ${created} created, ${skipped} skipped, ${failed} failed.`);
    if (failed > 0) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Analysis backfill failed.";
  console.error(message);
  process.exitCode = 1;
});
