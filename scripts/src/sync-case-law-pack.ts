import { readFileSync, writeFileSync } from "node:fs";

// Copies the editable pack into the server source so the build includes it.
const source = new URL("../../docs/ai/case-law-reference-pack.DRAFT.md", import.meta.url);
const target = new URL("../../artifacts/api-server/src/lib/ai/case-law-reference-pack.ts", import.meta.url);
const marker = "// BEGIN GENERATED PACK";
const current = readFileSync(target, "utf8");
const start = current.indexOf(marker);
if (start < 0) throw new Error("The generated section was not found.");
const text = readFileSync(source, "utf8").trim();
writeFileSync(target, `${current.slice(0, start)}${marker}\nexport const CASE_LAW_REFERENCE_PACK = ${JSON.stringify(text.split("\n"), null, 2)}.join("\\n");\n`);
console.log("Case-law reference pack copied into the server source.");
