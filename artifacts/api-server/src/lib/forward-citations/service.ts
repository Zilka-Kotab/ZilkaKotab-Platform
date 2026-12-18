import { asc, inArray, isNull } from "drizzle-orm";
import { db, monitoredPatentsTable, patentForwardCitationsTable } from "@workspace/db";
import { fetchBulkFile } from "./bulk-reader";
import { citationPatentId, collectForwardCitations, planCitationRun, type BulkFile } from "./collect";

const PRODUCT_URL = "https://api.uspto.gov/api/v1/datasets/products/PVGPATDIS";
const SOURCE = "USPTO ODP PVGPATDIS";
const FILE_NAMES: Record<BulkFile, string> = {
  citations: "g_us_patent_citation.tsv.zip",
  patents: "g_patent.tsv.zip",
  assignees: "g_assignee_disambiguated.tsv.zip",
};

interface ProductFile {
  fileName: string;
  fileDataToDate: string;
  fileReleaseDate: string;
  fileDownloadURI: string;
}

async function productFiles(apiKey: string): Promise<Record<BulkFile, ProductFile>> {
  const response = await fetchBulkFile(PRODUCT_URL, { apiKey });
  const body = await response.json() as {
    bulkDataProductBag?: Array<{ productFileBag?: { fileDataBag?: ProductFile[] } }>;
  };
  const files = body.bulkDataProductBag?.[0]?.productFileBag?.fileDataBag ?? [];
  const find = (kind: BulkFile) => {
    const file = files.find((item) => item.fileName === FILE_NAMES[kind]);
    if (!file?.fileDownloadURI || !file.fileReleaseDate || !/^\d{4}-\d{2}-\d{2}/.test(file.fileDataToDate ?? "")) {
      throw new Error(`USPTO did not list a usable ${FILE_NAMES[kind]}.`);
    }
    return file;
  };
  return { citations: find("citations"), patents: find("patents"), assignees: find("assignees") };
}

export async function refreshForwardCitations(options: { force: boolean; log: (message: string) => void }) {
  const apiKey = process.env.USPTO_API_KEY?.trim();
  if (!apiKey) throw new Error("USPTO_API_KEY is not configured.");

  const patents = await db.select({ id: monitoredPatentsTable.id, patentNumber: monitoredPatentsTable.patentNumber })
    .from(monitoredPatentsTable)
    .where(isNull(monitoredPatentsTable.archivedAt))
    .orderBy(asc(monitoredPatentsTable.id));
  const targets: Array<{ id: number; citationId: string }> = [];
  for (const patent of patents) {
    const citationId = citationPatentId(patent.patentNumber);
    if (citationId) targets.push({ id: patent.id, citationId });
    else options.log(`Skipped ${patent.patentNumber}: not a recognized U.S. patent number.`);
  }
  if (!targets.length) {
    options.log("No patents to update.");
    return;
  }

  const files = await productFiles(apiKey);
  const targetIds = targets.map((target) => target.id);
  const rows = await db.select({
    sourceReleasedAt: patentForwardCitationsTable.sourceReleasedAt,
    retrievedAt: patentForwardCitationsTable.retrievedAt,
  }).from(patentForwardCitationsTable).where(inArray(patentForwardCitationsTable.patentId, targetIds));
  const release = files.citations.fileReleaseDate;
  const plan = planCitationRun({ rows, targetCount: targets.length, release, force: options.force, now: new Date() });
  if (plan === "CURRENT") {
    options.log(`Already current with the USPTO release of ${release}. Nothing downloaded.`);
    return;
  }
  if (plan === "TOO_SOON") {
    options.log("The last run was less than 30 days ago. Nothing downloaded. Use --force to run anyway.");
    return;
  }

  const citations = await collectForwardCitations(new Set(targets.map((target) => target.citationId)), async (kind) => {
    options.log(`Reading ${files[kind].fileName}…`);
    const response = await fetchBulkFile(files[kind].fileDownloadURI, { apiKey });
    if (!response.body) throw new Error(`USPTO returned no data for ${files[kind].fileName}.`);
    return response.body as unknown as AsyncIterable<Uint8Array>;
  });

  const retrievedAt = new Date();
  // One transaction: a failed run leaves the previous results in place.
  const saved = await db.transaction(async (tx) => {
    const remaining = new Set((await tx.select({ id: monitoredPatentsTable.id }).from(monitoredPatentsTable)
      .where(inArray(monitoredPatentsTable.id, targetIds)).for("key share")).map((row) => row.id));
    let count = 0;
    for (const target of targets) {
      const found = citations.get(target.citationId);
      if (!found || !remaining.has(target.id)) continue;
      const values = {
        ...found,
        source: SOURCE,
        dataThrough: files.citations.fileDataToDate.slice(0, 10),
        sourceReleasedAt: release,
        retrievedAt,
      };
      await tx.insert(patentForwardCitationsTable).values({ patentId: target.id, ...values })
        .onConflictDoUpdate({ target: patentForwardCitationsTable.patentId, set: values });
      count += 1;
    }
    return count;
  });
  options.log(`Saved forward citations for ${saved} patents (data through ${files.citations.fileDataToDate.slice(0, 10)}).`);
}
