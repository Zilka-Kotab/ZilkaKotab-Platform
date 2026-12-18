import { gte, sql } from "drizzle-orm";
import { aiUsageEventsTable, db } from "@workspace/db";
import { createUsageMonitor } from "./usage-events";

export const databaseUsageMonitor = createUsageMonitor({
  async usageSince(since) {
    const [row] = await db.select({
      tokens: sql<string>`coalesce(sum(${aiUsageEventsTable.inputTokens}::bigint + ${aiUsageEventsTable.outputTokens}), 0)`,
      webSearchRequests: sql<string>`coalesce(sum(${aiUsageEventsTable.webSearchRequests}), 0)`,
    }).from(aiUsageEventsTable).where(gte(aiUsageEventsTable.createdAt, since));
    return { tokens: Number(row.tokens), webSearchRequests: Number(row.webSearchRequests) };
  },
  async insert(event) {
    await db.insert(aiUsageEventsTable).values(event);
  },
});
