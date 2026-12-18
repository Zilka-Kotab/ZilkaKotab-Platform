import { createHash } from "node:crypto";
import { pool } from "@workspace/db";
import { logger } from "../logger";
import { AnalysisBusyError } from "./patent-analysis-core";

// Each holder keeps a database connection for the whole AI call, so holders are limited to
// leave connections free for everything else (the pool has 10).
const MAX_HOLDERS = 4;
let holders = 0;

/** Never waits: a second request for the same patent, on any instance, is told it is in progress. */
export async function withAnalysisLock<T>(patentId: number, operation: () => Promise<T>): Promise<T> {
  if (holders >= MAX_HOLDERS) throw new AnalysisBusyError();
  holders += 1;
  try {
    const key = createHash("sha256").update(`patent-analysis:${patentId}`).digest().readBigInt64BE(0).toString();
    const client = await pool.connect();
    let failure: Error | undefined;
    const onError = (error: Error) => {
      failure = error;
      logger.warn({ err: error, patentId }, "Analysis lock connection was lost");
    };
    client.on("error", onError);
    try {
      const { rows } = await client.query("SELECT pg_try_advisory_lock($1::bigint) AS locked", [key]);
      if (!rows[0]?.locked) throw new AnalysisBusyError();
      try {
        return await operation();
      } finally {
        await client.query("SELECT pg_advisory_unlock($1::bigint)", [key]).catch(onError);
      }
    } finally {
      client.off("error", onError);
      // A broken connection is discarded, which also releases its lock.
      client.release(failure);
    }
  } finally {
    holders -= 1;
  }
}
