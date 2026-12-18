import { parseFields, readZippedTsv } from "./bulk-reader";

export interface CitingPatent {
  patentNumber: string;
  title: string | null;
  grantDate: string | null;
  assignee: string | null;
}

export interface ForwardCitations {
  citationCount: number;
  citingPatents: CitingPatent[];
  topAssignees: Array<{ assignee: string; count: number }>;
}

export type BulkFile = "citations" | "patents" | "assignees";
export type OpenBulkFile = (file: BulkFile) => Promise<AsyncIterable<Uint8Array>>;

const TOP_ASSIGNEE_LIMIT = 10;
const MINIMUM_DAYS_BETWEEN_RUNS = 30;

/** The id used in the USPTO bulk files, or null if the stored number is not a U.S. patent number. */
export function citationPatentId(patentNumber: string): string | null {
  const match = patentNumber.toUpperCase().replace(/[\s,]/g, "").match(/^US(RE|PP|D|H|T)?0*(\d{1,8})(?:[A-Z]\d?)?$/);
  return match ? `${match[1] ?? ""}${match[2]}` : null;
}

export function planCitationRun(options: {
  rows: Array<{ sourceReleasedAt: string; retrievedAt: Date }>;
  targetCount: number;
  release: string;
  force: boolean;
  now: Date;
}): "RUN" | "CURRENT" | "TOO_SOON" {
  if (options.force) return "RUN";
  const { rows } = options;
  if (rows.length >= options.targetCount && rows.every((row) => row.sourceReleasedAt === options.release)) return "CURRENT";
  const latest = Math.max(0, ...rows.map((row) => row.retrievedAt.getTime()));
  return options.now.getTime() - latest < MINIMUM_DAYS_BETWEEN_RUNS * 86_400_000 ? "TOO_SOON" : "RUN";
}

const firstField = (line: string) => {
  const end = line.indexOf("\t");
  return end < 0 ? "" : line.slice(0, end).replace(/"/g, "");
};

/** Reads each file once, keeping only rows about the wanted patents. */
export async function collectForwardCitations(
  wanted: Set<string>,
  open: OpenBulkFile,
): Promise<Map<string, ForwardCitations>> {
  const citingByCited = new Map<string, Set<string>>([...wanted].map((id) => [id, new Set<string>()]));
  const citing = new Set<string>();
  await readZippedTsv(await open("citations"), ["patent_id", "citation_patent_id"], (line, column) => {
    // Both ids come before any free text, so stray line breaks in names cannot shift them.
    const fields = line.split("\t", column("citation_patent_id") + 1);
    const cited = (fields[column("citation_patent_id")] ?? "").replace(/"/g, "");
    const group = citingByCited.get(cited);
    const id = (fields[column("patent_id")] ?? "").replace(/"/g, "");
    if (!group || !/^[A-Z]*\d+$/.test(id)) return;
    group.add(id);
    citing.add(id);
  });

  const details = new Map<string, { title: string | null; grantDate: string | null }>();
  const withdrawn = new Set<string>();
  await readZippedTsv(
    await open("patents"),
    ["patent_id", "patent_date", "patent_title", "withdrawn", "filename"],
    (line, column) => {
      const id = firstField(line);
      if (!citing.has(id)) return true;
      const fields = parseFields(line);
      if (fields.length <= column("filename")) return false;
      if (fields[column("withdrawn")] === "1") withdrawn.add(id);
      details.set(id, {
        title: fields[column("patent_title")] || null,
        grantDate: /^\d{4}-\d{2}-\d{2}$/.test(fields[column("patent_date")]) ? fields[column("patent_date")] : null,
      });
      return true;
    },
  );

  const assignees = new Map<string, { sequence: number; name: string }>();
  await readZippedTsv(
    await open("assignees"),
    [
      "patent_id", "assignee_sequence", "disambig_assignee_individual_name_first",
      "disambig_assignee_individual_name_last", "disambig_assignee_organization", "location_id",
    ],
    (line, column) => {
      const id = firstField(line);
      if (!citing.has(id)) return true;
      const fields = parseFields(line);
      if (fields.length <= column("location_id")) return false;
      const name = fields[column("disambig_assignee_organization")]
        || [fields[column("disambig_assignee_individual_name_first")], fields[column("disambig_assignee_individual_name_last")]]
          .filter(Boolean).join(" ");
      const sequence = Number(fields[column("assignee_sequence")]);
      const existing = assignees.get(id);
      if (name && (!existing || sequence < existing.sequence)) assignees.set(id, { sequence, name });
      return true;
    },
  );

  const result = new Map<string, ForwardCitations>();
  for (const [cited, ids] of citingByCited) {
    const citingPatents = [...ids].filter((id) => !withdrawn.has(id)).map((id): CitingPatent => ({
      patentNumber: id,
      title: details.get(id)?.title ?? null,
      grantDate: details.get(id)?.grantDate ?? null,
      assignee: assignees.get(id)?.name ?? null,
    })).sort((left, right) =>
      (right.grantDate ?? "").localeCompare(left.grantDate ?? "") || right.patentNumber.localeCompare(left.patentNumber, undefined, { numeric: true }));
    const counts = new Map<string, { assignee: string; count: number }>();
    for (const { assignee } of citingPatents) {
      if (!assignee) continue;
      const entry = counts.get(assignee.toLowerCase()) ?? { assignee, count: 0 };
      entry.count += 1;
      counts.set(assignee.toLowerCase(), entry);
    }
    result.set(cited, {
      citationCount: citingPatents.length,
      citingPatents,
      topAssignees: [...counts.values()]
        .sort((left, right) => right.count - left.count || left.assignee.localeCompare(right.assignee))
        .slice(0, TOP_ASSIGNEE_LIMIT),
    });
  }
  return result;
}

interface StoredCitations {
  citationCount: number;
  topAssignees: unknown;
  dataThrough: string;
  retrievedAt: Date;
}

export function serializeCitationSummary(row: (StoredCitations & { citingPatents?: unknown }) | undefined) {
  return row ? {
    count: row.citationCount,
    topAssignees: row.topAssignees,
    dataThrough: row.dataThrough,
    retrievedAt: row.retrievedAt,
  } : null;
}
