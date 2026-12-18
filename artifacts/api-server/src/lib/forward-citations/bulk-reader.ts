import { createInflateRaw, type InflateRaw } from "node:zlib";

const API_HOST = "api.uspto.gov";
const MAX_REDIRECTS = 5;
const MAX_CONTINUATION_LINES = 5;

/** Downloads redirect to another host, so redirects are followed here to keep the key on the API host. */
export async function fetchBulkFile(
  startUrl: string,
  options: { apiKey: string; fetch?: typeof fetch },
): Promise<Response> {
  const request = options.fetch ?? fetch;
  let url = new URL(startUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (url.protocol !== "https:") throw new Error("USPTO download refused: the URL is not https.");
    const response = await request(url, {
      redirect: "manual",
      headers: url.hostname === API_HOST ? { "X-API-KEY": options.apiKey } : {},
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw new Error("USPTO download redirect had no location.");
      url = new URL(location, url);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`USPTO download failed with status ${response.status}.`);
    }
    return response;
  }
  throw new Error("USPTO download redirected too many times.");
}

/** Yields the raw deflate data of the first entry in a zip, without buffering the file. */
async function* firstEntryData(source: AsyncIterable<Uint8Array>) {
  let head = Buffer.alloc(0);
  let inEntry = false;
  for await (const chunk of source) {
    if (inEntry) {
      yield chunk;
      continue;
    }
    head = Buffer.concat([head, chunk]);
    if (head.length < 30) continue;
    if (head.readUInt32LE(0) !== 0x04034b50 || head.readUInt16LE(8) !== 8) {
      throw new Error("USPTO bulk file is not a deflated zip.");
    }
    const start = 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    if (head.length < start) continue;
    inEntry = true;
    if (head.length > start) yield head.subarray(start);
  }
  if (!inEntry) throw new Error("USPTO bulk file ended before its data began.");
}

/**
 * stream.pipeline() is not used because the zip's directory follows the data: inflate closes
 * when the data ends, and pipeline reports the unread remainder as a premature close.
 * A truncated file still fails, because inflate.end() rejects unfinished data.
 */
async function feed(source: AsyncIterable<Uint8Array>, inflate: InflateRaw): Promise<void> {
  try {
    for await (const chunk of firstEntryData(source)) {
      if (inflate.destroyed || inflate.readableEnded) return;
      if (!inflate.write(chunk)) {
        await new Promise<void>((resolve) => {
          const done = () => {
            inflate.off("drain", done).off("close", done);
            resolve();
          };
          inflate.on("drain", done).on("close", done);
          if (inflate.destroyed) done();
        });
      }
    }
    if (!inflate.destroyed) inflate.end();
  } catch (error) {
    // Surfaces in the reader's loop.
    inflate.destroy(error instanceof Error ? error : new Error("USPTO download failed."));
  }
}

export function parseFields(line: string): string[] {
  return line.split("\t").map((field) => field.startsWith('"') && field.endsWith('"') && field.length > 1
    ? field.slice(1, -1).replace(/""/g, '"')
    : field);
}

/**
 * Streams a zipped, tab-separated file. `onRow` receives the raw line; `fields` parses it.
 * A row the caller wants can span lines when a title contains a line break, so `fields`
 * is only complete once the row has every column; `onRow` returns false to ask for more.
 */
export async function readZippedTsv(
  source: AsyncIterable<Uint8Array>,
  requiredColumns: string[],
  onRow: (line: string, column: (name: string) => number) => boolean | void,
): Promise<void> {
  let columns: Map<string, number> | null = null;
  let pending: { text: string; lines: number } | null = null;

  const handleLine = (line: string) => {
    if (!columns) {
      columns = new Map(parseFields(line).map((name, index) => [name, index]));
      const missing = requiredColumns.filter((name) => !columns!.has(name));
      if (missing.length) throw new Error(`USPTO bulk file is missing expected columns: ${missing.join(", ")}.`);
      return;
    }
    const row: { text: string; lines: number } = pending
      ? { text: `${pending.text} ${line}`, lines: pending.lines + 1 }
      : { text: line, lines: 1 };
    pending = null;
    if (onRow(row.text, (name) => columns!.get(name) ?? -1) === false) {
      if (row.lines > MAX_CONTINUATION_LINES) throw new Error("USPTO bulk file has a row that could not be read.");
      pending = row;
    }
  };

  const inflate = createInflateRaw();
  inflate.setEncoding("utf8");
  const feeding = feed(source, inflate);
  let rest = "";
  for await (const part of inflate as AsyncIterable<string>) {
    const lines = (rest + part).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) handleLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  }
  await feeding;
  if (rest) handleLine(rest);
  if (!columns) throw new Error("USPTO bulk file was empty.");
  if (pending) throw new Error("USPTO bulk file ended in the middle of a row.");
}
