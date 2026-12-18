import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

// Runs from the scripts package, so the repository root is one level up.
const repositoryRoot = resolve(process.cwd(), "..");
const localEnvFile = resolve(repositoryRoot, ".env.local");
if (existsSync(localEnvFile)) process.loadEnvFile(localEnvFile);

async function main() {
  const { asc } = await import("drizzle-orm");
  const { aiUsageEventsTable, db, pool } = await import("@workspace/db");
  const { AI_PRICES } = await import("./lib/ai/ai-prices");
  const { buildUsageReports } = await import("./lib/ai/usage-report");
  try {
    const events = await db.transaction(
      (tx) => tx.select().from(aiUsageEventsTable).orderBy(asc(aiUsageEventsTable.createdAt)),
      { accessMode: "read only" },
    );
    const directory = resolve(repositoryRoot, "reports/ai-usage");
    await mkdir(directory, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 10);
    for (const [name, content] of Object.entries(buildUsageReports(events, AI_PRICES))) {
      const path = resolve(directory, `${stamp}-${name}`);
      await writeFile(path, content);
      console.log(path);
    }
    console.log(`${events.length} AI calls reported.`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "AI usage report failed.");
  process.exitCode = 1;
});
