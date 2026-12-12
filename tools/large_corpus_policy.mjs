import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sanitizeLogDetails } from "../src/foundation/log_details.js";

const expected = new Map([["bp_quad", true], ["netcard", false]]);
export const largeManifestPath = () => resolve(process.env.NGB_LARGE_CORPUS_MANIFEST ||
  "dc_runs/benchmarks_1m/manifest.json");

function check(value, problem, code = "corpus.invalid-manifest") {
  if (!value) throw Object.assign(new Error(problem), { code });
}

export function validateLargeManifest(manifest) {
  check(manifest?.version === 1 && Array.isArray(manifest.cases) && manifest.cases.length === expected.size,
    "Expected version 1 with both bp_quad and netcard");
  const pending = new Map(expected);
  for (const entry of manifest.cases) {
    check(pending.has(entry?.name), "Missing, duplicate or unrecognized benchmark");
    const { name, kind, path, sha256, topModule, expectedMinCells, hierarchical } = entry;
    check(hierarchical === pending.get(name) && kind === "verilog", "Incorrect type or hierarchy for " + name);
    check(typeof path === "string" && /\.v$/i.test(path) && !path.includes("\0"), "Expected Verilog path for " + name);
    check(typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256), "Invalid SHA-256 for " + name);
    check(typeof topModule === "string" && topModule.trim() && topModule.length <= 1024, "Missing top module for " + name);
    check(Number.isSafeInteger(expectedMinCells) && expectedMinCells >= 900000, "Invalid 1M cell floor for " + name);
    pending.delete(name);
  }
  return manifest.cases;
}

export async function verifyLargeCorpus(manifestPath = largeManifestPath()) {
  const file = resolve(manifestPath);
  const info = await stat(file).catch(cause => {
    throw Object.assign(new Error("Configure NGB_LARGE_CORPUS_MANIFEST or dc_runs/benchmarks_1m/manifest.json", { cause }),
      { code: "corpus.missing-manifest" });
  });
  check(info.isFile() && info.size <= 65536, "Expected a manifest file of at most 64 KiB");
  const entries = validateLargeManifest(JSON.parse(await readFile(file, "utf8")));
  const cases = [], hashes = new Set();
  for (const entry of entries) {
    const path = await realpath(resolve(dirname(file), entry.path));
    const input = await stat(path);
    check(input.isFile() && input.size, "Expected a non-empty netlist for " + entry.name);
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(path)) digest.update(chunk);
    const hash = digest.digest("hex");
    check(hash === entry.sha256, "SHA-256 mismatch for " + entry.name, "corpus.hash-mismatch");
    check(!hashes.has(hash), "The two benchmarks must be distinct");
    hashes.add(hash);
    cases.push(Object.freeze({ ...entry, path, bytes: input.size }));
  }
  return Object.freeze(cases);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const cases = await verifyLargeCorpus(process.argv[2]);
    console.log(JSON.stringify({ operation: "corpus.verify", cases }, null, 2));
  } catch (error) {
    console.error(JSON.stringify(sanitizeLogDetails({ operation: "corpus.verify",
      code: error.code || "corpus.invalid-manifest", error })));
    process.exitCode = 1;
  }
}
