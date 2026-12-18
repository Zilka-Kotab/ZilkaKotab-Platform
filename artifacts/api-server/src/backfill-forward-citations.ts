import { existsSync } from "node:fs";
import { resolve } from "node:path";

const localEnvFile = resolve(process.cwd(), "../.env.local");
if (existsSync(localEnvFile)) process.loadEnvFile(localEnvFile);

async function main() {
  const { pool } = await import("@workspace/db");
  const { refreshForwardCitations } = await import("./lib/forward-citations/service");
  try {
    await refreshForwardCitations({
      force: process.argv.includes("--force"),
      log: (message) => console.log(message),
    });
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Forward citation update failed.");
  process.exitCode = 1;
});
