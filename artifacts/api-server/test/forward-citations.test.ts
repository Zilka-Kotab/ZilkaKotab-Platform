import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { fetchBulkFile, readZippedTsv } from "../src/lib/forward-citations/bulk-reader";
import {
  citationPatentId,
  collectForwardCitations,
  planCitationRun,
  serializeCitationSummary,
} from "../src/lib/forward-citations/collect";

/** A single-entry zip: local header, deflated data, then a stand-in for the central directory. */
function zip(text: string, name = "data.tsv") {
  const data = deflateRawSync(Buffer.from(text));
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(8, 8);
  header.writeUInt16LE(name.length, 26);
  return Buffer.concat([header, Buffer.from(name), data, Buffer.from("PK\u0001\u0002 central directory")]);
}

async function* chunks(buffer: Buffer, size = 7) {
  for (let offset = 0; offset < buffer.length; offset += size) yield buffer.subarray(offset, offset + size);
}

const CITATIONS = [
  '"patent_id"\t"citation_sequence"\t"citation_patent_id"\t"citation_date"\t"record_name"\t"wipo_kind"\t"citation_category"',
  '"11000001"\t0\t"9000001"\t"2015-04-01"\t"Small"\t"A"\t"cited by examiner"',
  '"11000001"\t1\t"9000001"\t"2015-04-01"\t"Small"\t"A"\t"cited by applicant"',
  '"11000002"\t0\t"9000001"\t"2015-04-01"\t"Line\nbreak "" quote"\t"A"\t"cited by examiner"',
  '"11000003"\t0\t"9000001"\t"2015-04-01"\t"Small"\t"A"\t"cited by examiner"',
  '"11000004"\t0\t"7777777"\t"2010-04-01"\t"Other"\t"A"\t"cited by examiner"',
].join("\n");
const PATENTS = [
  '"patent_id"\t"patent_type"\t"patent_date"\t"patent_title"\t"wipo_kind"\t"num_claims"\t"withdrawn"\t"filename"',
  '"11000001"\t"utility"\t"2021-05-11"\t"First ""quoted"" title"\t"B2"\t20\t0\t"a.xml"',
  '"11000002"\t"utility"\t"2022-06-14"\t"Split\ntitle"\t"B2"\t20\t0\t"b.xml"',
  '"11000003"\t"utility"\t"2021-05-11"\t"Withdrawn"\t"B2"\t20\t1\t"c.xml"',
].join("\n");
const ASSIGNEES = [
  '"patent_id"\t"assignee_sequence"\t"assignee_id"\t"disambig_assignee_individual_name_first"\t"disambig_assignee_individual_name_last"\t"disambig_assignee_organization"\t"assignee_type"\t"location_id"',
  '"11000001"\t1\t"x"\t""\t""\t"Second Owner"\t2\t"l"',
  '"11000001"\t0\t"x"\t""\t""\t"Acme, Inc."\t2\t"l"',
  '"11000002"\t0\t"x"\t"Ada"\t"Example"\t""\t4\t"l"',
].join("\n");

const open = (files: Record<string, string>) => async (name: string) => chunks(zip(files[name]));
const sources = { citations: CITATIONS, patents: PATENTS, assignees: ASSIGNEES };

test("counts distinct citing patents, drops withdrawn ones and adds details", async () => {
  const result = await collectForwardCitations(new Set(["9000001", "8000000"]), open(sources));
  const cited = result.get("9000001")!;
  assert.equal(cited.citationCount, 2);
  assert.deepEqual(cited.citingPatents, [
    { patentNumber: "11000002", title: "Split title", grantDate: "2022-06-14", assignee: "Ada Example" },
    { patentNumber: "11000001", title: 'First "quoted" title', grantDate: "2021-05-11", assignee: "Acme, Inc." },
  ]);
  assert.deepEqual(cited.topAssignees, [{ assignee: "Acme, Inc.", count: 1 }, { assignee: "Ada Example", count: 1 }]);
  assert.deepEqual(result.get("8000000"), { citationCount: 0, citingPatents: [], topAssignees: [] });
});

test("a citing patent missing from the details file still counts", async () => {
  const result = await collectForwardCitations(new Set(["7777777"]), open(sources));
  assert.deepEqual(result.get("7777777")!.citingPatents, [
    { patentNumber: "11000004", title: null, grantDate: null, assignee: null },
  ]);
});

test("a changed file format stops the run", async () => {
  await assert.rejects(
    collectForwardCitations(new Set(["9000001"]), open({ ...sources, citations: CITATIONS.replace('"citation_patent_id"', '"cited_id"') })),
    /citation_patent_id/,
  );
});

test("a truncated or non-zip download stops the run", async () => {
  const whole = zip(CITATIONS);
  const read = (buffer: Buffer) => readZippedTsv(chunks(buffer), ["patent_id"], () => {});
  await read(whole);
  // Large enough to exercise backpressure, with the directory arriving in later chunks.
  const many = Array.from({ length: 200_000 }, (_, index) => `"${index * 7919}"\t"${Math.sin(index)}"`);
  const big = zip(['"patent_id"\t"x"', ...many].join("\n"));
  let rows = 0;
  await readZippedTsv(chunks(Buffer.concat([big, Buffer.alloc(300_000)]), 16_384), ["patent_id"], () => { rows += 1; });
  assert.equal(rows, 200_000);
  await assert.rejects(readZippedTsv(chunks(big.subarray(0, big.length / 2), 16_384), ["patent_id"], () => {}));
  await assert.rejects(readZippedTsv(chunks(big, 16_384), ["patent_id"], () => { throw new Error("stop"); }), /stop/);
  async function* dropped() { yield big.subarray(0, 50_000); throw new Error("connection lost"); }
  await assert.rejects(readZippedTsv(dropped(), ["patent_id"], () => {}), /connection lost/);
  await assert.rejects(read(whole.subarray(0, 90)));
  await assert.rejects(read(whole.subarray(0, 10)));
  await assert.rejects(read(Buffer.from("<html>not a zip file at all, just an error page</html>")));
});

test("the API key goes only to api.uspto.gov", async () => {
  const seen: Array<{ host: string; key: string | null }> = [];
  const fakeFetch = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    seen.push({ host: url.hostname, key: new Headers(init?.headers).get("x-api-key") });
    assert.equal(init?.redirect, "manual");
    return url.hostname === "api.uspto.gov"
      ? new Response(null, { status: 302, headers: { location: "https://data.uspto.gov/file.zip" } })
      : new Response("body", { status: 200 });
  }) as typeof fetch;
  await fetchBulkFile("https://api.uspto.gov/file", { apiKey: "test-key", fetch: fakeFetch });
  assert.deepEqual(seen, [{ host: "api.uspto.gov", key: "test-key" }, { host: "data.uspto.gov", key: null }]);
  const badRedirect = (async () => new Response(null, { status: 302, headers: { location: "http://data.uspto.gov/x" } })) as typeof fetch;
  await assert.rejects(fetchBulkFile("https://api.uspto.gov/file", { apiKey: "test-key", fetch: badRedirect }), /https/);
  const forbidden = (async () => new Response("no", { status: 403 })) as typeof fetch;
  await assert.rejects(fetchBulkFile("https://api.uspto.gov/file", { apiKey: "test-key", fetch: forbidden }), /403/);
});

test("stored numbers map to bulk-file ids; unrecognized ones are left out", () => {
  assert.equal(citationPatentId("US9000001"), "9000001");
  assert.equal(citationPatentId("US09000001B2"), "9000001");
  assert.equal(citationPatentId("USRE45123E1"), "RE45123");
  assert.equal(citationPatentId("USD0123456"), "D123456");
  assert.equal(citationPatentId("EP1234567B1"), null);
  assert.equal(citationPatentId("US20200123456A1"), null);
});

test("runs are skipped when current and refused within 30 days unless forced", () => {
  const now = new Date("2026-11-24T00:00:00Z");
  const row = (release: string, retrieved: string) => ({ sourceReleasedAt: release, retrievedAt: new Date(retrieved) });
  assert.equal(planCitationRun({ rows: [], targetCount: 2, release: "r1", force: false, now }), "RUN");
  assert.equal(planCitationRun({ rows: [row("r1", "2026-01-01")], targetCount: 1, release: "r1", force: false, now }), "CURRENT");
  assert.equal(planCitationRun({ rows: [row("r1", "2026-01-01")], targetCount: 2, release: "r1", force: false, now }), "RUN");
  assert.equal(planCitationRun({ rows: [row("r1", "2026-11-10")], targetCount: 2, release: "r1", force: false, now }), "TOO_SOON");
  assert.equal(planCitationRun({ rows: [row("r0", "2026-11-10")], targetCount: 1, release: "r1", force: false, now }), "TOO_SOON");
  assert.equal(planCitationRun({ rows: [row("r1", "2026-11-10")], targetCount: 1, release: "r1", force: true, now }), "RUN");
});

test("the summary omits the citing list and is null when not retrieved", () => {
  assert.equal(serializeCitationSummary(undefined), null);
  const summary = serializeCitationSummary({
    citationCount: 2, topAssignees: [{ assignee: "Acme", count: 2 }], dataThrough: "2025-12-31",
    retrievedAt: new Date("2026-11-24T00:00:00Z"), citingPatents: [{ patentNumber: "1" }],
  });
  assert.equal(JSON.stringify(summary).includes("patentNumber"), false);
  assert.equal(summary?.count, 2);
});
