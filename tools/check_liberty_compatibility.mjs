import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createGunzip } from "node:zlib";
import { createProcessLog, writeProcessLogSafely } from "../src/app/processLog.js";
import { LIBERTY_LIMITS } from "../src/contracts/liberty.js";
import { readLibertySource } from "../src/domains/netlist/liberty_source.js";
import { decompressSingleGzip } from "./single_member_gzip.mjs";
import { buildLibertyModel } from "../src/infer/liberty_model.js";
import { createLibertyInterfaceExtractor } from "../src/parser/liberty_interface_extractor.js";
import { parseLiberty } from "../src/parser/liberty_parser.js";

const inventoryPath = new URL("../docs/research/cell_library_inventory_sources.json", import.meta.url);
const usage = "Usage: node tools/check_liberty_compatibility.mjs [--inventory-root=DIR] [file.lib[.gz] ...]";

// These coordinates refer to different texts. Keep actual pins/cells named "span" or "sourceName".
function semanticField(key, value) {
  if (key === "span" && value?.start?.offset !== undefined) return undefined;
  if (key === "sourceName" && typeof value === "string") return undefined;
  return value;
}

function describe(text, name) {
  const model = buildLibertyModel(parseLiberty(text, { name }));
  const hash = createHash("sha256");
  const add = record => hash.update(JSON.stringify(record, semanticField)).update("\n");
  for (const library of model.libraries) add(library);
  let pins = 0;
  // Bus bits may all inherit one expression. Avoid serializing the expanded cell in one string.
  for (const { pins: signals, powerPins, ...cell } of Object.values(model.cells)) {
    pins += Object.keys(signals).length;
    add(cell);
    for (const pin of Object.values(signals)) add(pin);
    for (const pin of Object.values(powerPins)) add(pin);
  }
  for (const diagnostic of model.diagnostics) add(diagnostic);
  return { cells: model.cellCount, pins, warnings: model.diagnostics.length, modelSha256: hash.digest("hex") };
}

// For small plain files the product reads the full text. Also exercise the incremental filter.
function extract(text, name) {
  const filter = createLibertyInterfaceExtractor({ name }), parts = [];
  let retained = 0;
  for (let i = 0; i < text.length; i += LIBERTY_LIMITS.sliceCharacters) {
    const part = filter.feed(text.slice(i, i + LIBERTY_LIMITS.sliceCharacters)).join("");
    retained += Buffer.byteLength(part);
    if (retained > LIBERTY_LIMITS.maxBytes) throw new Error("Liberty interface exceeds maxBytes");
    parts.push(part);
  }
  filter.finish();
  return parts.join("");
}

// Gzip always takes the extraction route. Independently check the expanded bytes,
// keeping a direct-reader input only when the entire expansion fits its budget.
async function expand(fileName, expectedBytes) {
  const hash = createHash("sha256");
  const parts = expectedBytes <= LIBERTY_LIMITS.maxBytes ? [] : null;
  let size = 0;
  await pipeline(createReadStream(fileName), createGunzip(), async chunks => {
    for await (const chunk of chunks) {
      size += chunk.length;
      if (size > expectedBytes) throw new Error("Gzip expansion grew between reads");
      hash.update(chunk);
      parts?.push(chunk);
    }
  });
  assert.equal(size, expectedBytes, "Gzip expansion changed between reads");
  return { contentSha256: hash.digest("hex"), text: parts && new TextDecoder().decode(Buffer.concat(parts)) };
}

async function checkFile({ fileName, expected }, context) {
  const hash = createHash("sha256"), compressed = /\.gz$/i.test(fileName);
  const input = await readLibertySource({
    size: (await stat(fileName)).size, compressed, decompress: decompressSingleGzip,
    async *open() {
      for await (const chunk of createReadStream(fileName)) {
        hash.update(chunk);
        yield chunk;
      }
    }
  }, { name: fileName });
  context.stage = "identity";
  const fileSha256 = hash.digest("hex");
  if (expected) assert.equal(fileSha256, expected.fileSha256, "Inventory file SHA-256 mismatch");
  const plain = compressed ? await expand(fileName, input.expandedBytes)
    : { contentSha256: fileSha256, text: input.extracted ? null : input.text };
  if (expected) assert.equal(plain.contentSha256, expected.contentSha256, "Inventory content SHA-256 mismatch");
  context.stage = "interface";
  const projected = input.extracted ? input.text : extract(input.text, fileName);
  const interfaceSha256 = createHash("sha256").update(projected).digest("hex");
  if (expected?.extraction) assert.equal(interfaceSha256, expected.extraction.interfaceSha256, "Inventory interface SHA-256 mismatch");
  const result = describe(projected, fileName + " [interface]");
  if (expected?.cells !== undefined) assert.equal(result.cells, expected.cells, "Inventory cell count mismatch");
  const compared = plain.text !== null;
  if (compared) {
    context.stage = "direct";
    const direct = describe(plain.text, fileName);
    context.stage = "compare";
    assert.equal(result.modelSha256, direct.modelSha256, "Extracted and direct Liberty models differ");
  }
  return { fileName, family: expected?.family, passed: true, compared, expandedBytes: input.expandedBytes,
    fileSha256, contentSha256: plain.contentSha256, interfaceSha256, ...result };
}

export async function runLibertyCompatibility(argv, { inventory, logProcess } = {}) {
  const log = createProcessLog({ capacity: 1 });
  const failure = (error, context) => {
    const details = { operation: "liberty.compatibility", code: "liberty.compatibility-failed", ...context, error };
    const diagnostic = log.append({ level: "error", phase: "parse", message: "Liberty compatibility check failed", details });
    if (logProcess) writeProcessLogSafely(logProcess, "error", "parse", diagnostic.message, details);
    return { passed: false, diagnostic };
  };
  const inputs = [], results = [];
  try {
    const { values, positionals } = parseArgs({ args: argv, options: { "inventory-root": { type: "string" } }, allowPositionals: true });
    const root = values["inventory-root"];
    if (root !== undefined) {
      if (!root) throw new Error(usage);
      const manifest = inventory ?? JSON.parse(await readFile(inventoryPath, "utf8"));
      for (const expected of manifest.sources) {
        if (expected.collection === "libraries") inputs.push({ fileName: resolve(root, expected.path), expected });
      }
      if (!inputs.length) throw new Error("Inventory contains no libraries");
    }
    for (const fileName of positionals) inputs.push({ fileName: resolve(fileName) });
    if (!inputs.length) throw new Error(usage);
  } catch (error) {
    return { exitCode: 1, output: failure(error, { stage: "inputs" }) };
  }
  for (const input of inputs) {
    const context = { fileName: input.fileName, stage: "read" };
    try { results.push(await checkFile(input, context)); }
    catch (error) { results.push(failure(error, context)); }
  }
  const passed = results.filter(row => row.passed).length;
  const summary = { files: inputs.length, passed, failed: inputs.length - passed, compared: results.filter(row => row.compared).length };
  return { exitCode: summary.failed ? 1 : 0, output: { summary, results } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { output, exitCode } = await runLibertyCompatibility(process.argv.slice(2));
  process.stdout.write(JSON.stringify(output, null, 2) + "\n");
  process.exitCode = exitCode;
}
