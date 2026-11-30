import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, rename, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";
import { StringDecoder } from "node:string_decoder";
import { LIBERTY_LIMITS } from "../src/contracts/liberty.js";
import { parseLiberty } from "../src/parser/liberty_parser.js";
import { buildLibertyModel } from "../src/infer/liberty_model.js";
import { createProcessLog, writeProcessLogSafely } from "../src/app/processLog.js";

const groups = {
  root: new Set(["library"]), library: new Set(["cell", "type"]),
  cell: new Set(["pin", "pg_pin", "bus", "bundle", "ff", "latch", "ff_bank", "latch_bank", "statetable", "memory"]),
  bus: new Set(["pin"]), bundle: new Set(["pin"])
};
const sequential = new Set(["ff", "latch", "ff_bank", "latch_bank"]);
const attributes = new Set([
  "direction", "function", "three_state", "clock", "pg_type", "bus_type", "bus_naming_style",
  "base_type", "data_type", "bit_width", "bit_from", "bit_to", "downto", "members",
  "clocked_on", "next_state", "clear", "preset", "enable", "data_in",
  "nom_process", "nom_voltage", "nom_temperature", "time_unit", "voltage_unit",
  "clock_gating_integrated_cell", "is_clock_gating_cell", "is_macro_cell", "is_memory_cell", "cell_footprint",
  "is_filler_cell", "is_decap_cell", "is_tap_cell", "is_pad", "pad_cell",
  "clock_gate_clock_pin", "clock_gate_enable_pin", "clock_gate_test_pin", "clock_gate_out_pin"
]);

/** Developer-only lexical filter. It never interprets or rewrites expressions.
 * Keep bounded interface statements; discard numeric tables as they stream past.
 * Opaque state/memory groups remain intact so inventory can fingerprint them.
 */
export function createLibertyInterfaceExtractor({ name = "library.lib", maxStatement = LIBERTY_LIMITS.maxToken,
  maxDepth = LIBERTY_LIMITS.maxDepth } = {}) {
  const stack = [{ type: "root", keep: true, opaque: false }];
  let current, quoted = false, escaped = false, comment = null, star = false, slash = false;
  let line = 1, column = 1, emitted = [];
  const fail = (message) => { throw new Error(`${name}:${line}:${column}: ${message}`); };
  const reset = () => { current = { name: "", text: "", named: false, keep: null, mode: null, depth: 0 }; };
  const append = (character) => {
    if (current.keep === false) return;
    current.text += character;
    if (current.text.length > maxStatement) fail("maxStatement exceeded in retained interface");
  };
  const nameDone = () => {
    if (current.named || !current.name) return;
    if (current.name === "include_file") fail("include_file is not supported; extraction requires a self-contained library");
    current.named = true;
    const parent = stack.at(-1);
    current.keep = Boolean(parent.keep && (parent.opaque || sequential.has(parent.type) ||
      attributes.has(current.name) || groups[parent.type]?.has(current.name)));
    if (!current.keep) current.text = "";
  };
  function normal(character) {
    if (!current.name && /\s/.test(character)) return;
    if (!current.named && !/[\s(){}:;,=]/.test(character)) {
      current.name += character; append(character); return;
    }
    nameDone();
    if (character === "{") {
      if (!current.name || current.mode !== "(" || current.depth !== 0) fail("Invalid group header");
      if (stack.length >= maxDepth) fail("maxDepth exceeded");
      const parent = stack.at(-1), type = current.name;
      const keep = Boolean(parent.keep && (parent.opaque || groups[parent.type]?.has(type)));
      const opaque = parent.opaque || ["statetable", "memory"].includes(type);
      if (keep) emitted.push(current.text + "{\n");
      stack.push({ type, keep, opaque }); reset(); return;
    }
    if (character === "}") {
      if (current.name && current.keep) fail("Missing semicolon in retained interface");
      if (stack.length === 1) fail("Unexpected group end");
      if (stack.pop().keep) emitted.push("}\n");
      reset(); return;
    }
    if (character === ";") {
      if (current.depth !== 0) fail("Unclosed statement arguments");
      if (current.name && current.keep) emitted.push(current.text + ";\n");
      reset(); return;
    }
    if (!current.mode && ["(", ":", "="].includes(character)) current.mode = character;
    if (character === "(") current.depth += 1;
    if (character === ")" && --current.depth < 0) fail("Unexpected ')'");
    if (current.depth > maxDepth) fail("maxDepth exceeded");
    append(character);
    // Some supplied ASAP7 files omit ';' after area. Only discarded metadata
    // may end at a newline; retained pin/state syntax still requires validation.
    if (character === "\n" && !current.keep && [":", "="].includes(current.mode) && current.depth === 0) reset();
  }
  function character(value) {
    if (comment === "line") {
      if (value === "\n") { comment = null; normal(value); }
      return;
    }
    if (comment === "block") {
      if (star && value === "/") { comment = null; star = false; }
      else star = value === "*";
      return;
    }
    if (quoted) {
      append(value);
      if (escaped) escaped = false;
      else if (value === "\\") escaped = true;
      else if (value === '"') quoted = false;
      return;
    }
    if (slash) {
      slash = false;
      if (value === "/" || value === "*") { comment = value === "/" ? "line" : "block"; append(" "); return; }
      normal("/");
    }
    if (value === "/") { slash = true; return; }
    if (value === '"') { nameDone(); quoted = true; append(value); return; }
    normal(value);
  }
  reset();
  return {
    feed(text) {
      emitted = [];
      for (const value of text) {
        character(value);
        if (value === "\n") { line += 1; column = 1; } else column += 1;
      }
      return emitted;
    },
    finish() {
      if (slash) normal("/");
      if (quoted || comment === "block") fail("Unterminated string or comment");
      if (stack.length !== 1) fail("Unclosed Liberty group");
      nameDone();
      if (current.name && current.keep) fail("Unfinished retained statement");
    }
  };
}

/** Stream original bytes, then validate the small extracted source with the
 * unchanged production parser/model before publishing either output artifact.
 */
export async function extractLibertyInterfaces(input, output, { metadataPath = `${output}.json`,
  maxInputBytes = 2 * 1024 ** 3, maxOutputBytes = LIBERTY_LIMITS.maxBytes } = {}) {
  const paths = [input, output, metadataPath].map((path) => resolve(path));
  if (new Set(paths).size !== paths.length) throw new Error("Input, interface output and metadata paths must differ");
  const info = await stat(paths[0]);
  if (info.size > maxInputBytes) throw new Error("maxInputBytes exceeded before extraction");
  const suffix = `.part-${process.pid}-${randomUUID()}`, temporary = paths[1] + suffix, metadataTemporary = paths[2] + suffix;
  const originalHash = createHash("sha256"), expandedHash = createHash("sha256"), interfaceHash = createHash("sha256");
  const decoder = new StringDecoder("utf8"), extractor = createLibertyInterfaceExtractor({ name: paths[0] });
  let handle, raw, decoded, expandedBytes = 0, interfaceBytes = 0;
  try {
    handle = await open(temporary, "wx");
    const consume = async (text) => {
      const data = Buffer.from(extractor.feed(text).join(""));
      interfaceBytes += data.length;
      if (interfaceBytes > maxOutputBytes) throw new Error("maxOutputBytes exceeded in extracted interface");
      if (data.length) { interfaceHash.update(data); await handle.writeFile(data); }
    };
    raw = createReadStream(paths[0], { highWaterMark: 65536 });
    raw.on("data", (chunk) => originalHash.update(chunk));
    decoded = paths[0].endsWith(".gz") ? raw.pipe(createGunzip({ chunkSize: 65536 })) : raw;
    raw.on("error", (error) => decoded.destroy(error));
    for await (const chunk of decoded) {
      expandedBytes += chunk.length;
      if (expandedBytes > maxInputBytes) throw new Error("maxInputBytes exceeded while expanding library");
      expandedHash.update(chunk); await consume(decoder.write(chunk));
    }
    await consume(decoder.end()); extractor.finish(); await handle.close(); handle = null;
    const text = await readFile(temporary, "utf8");
    const model = buildLibertyModel(parseLiberty(text, { name: paths[0] }));
    const metadata = { schemaVersion: 1, method: "streamed-liberty-interface-v1", fileName: paths[0],
      originalBytes: info.size, expandedBytes, interfaceBytes, originalSha256: originalHash.digest("hex"),
      expandedSha256: expandedHash.digest("hex"), interfaceSha256: interfaceHash.digest("hex"),
      libraries: model.libraries.map((library) => library.name), cells: model.cellCount,
      limits: { maxInputBytes, maxOutputBytes, maxStatement: LIBERTY_LIMITS.maxToken, maxDepth: LIBERTY_LIMITS.maxDepth },
      omitted: ["timing/power numeric tables", "non-interface metadata", "test_cell auxiliary test views"],
      compatibility: "Only omitted attributes may end at a newline without a semicolon; retained expressions are copied verbatim." };
    const metadataHandle = await open(metadataTemporary, "wx");
    try { await metadataHandle.writeFile(JSON.stringify(metadata, null, 2) + "\n"); } finally { await metadataHandle.close(); }
    await rename(temporary, paths[1]); await rename(metadataTemporary, paths[2]);
    return metadata;
  } finally {
    raw?.destroy(); decoded?.destroy();
    // Cleanup must never replace a parser/read/write failure with its own error.
    await Promise.allSettled([handle?.close(), rm(temporary, { force: true }), rm(metadataTemporary, { force: true })]);
  }
}

export async function runLibertyInterfaceExtraction(argv, { logProcess } = {}) {
  try {
    if (argv.length !== 2) throw new Error("Usage: node tools/extract_liberty_interfaces.mjs input.lib[.gz] output.lib");
    return { exitCode: 0, output: { status: "ok", metadata: await extractLibertyInterfaces(...argv) } };
  } catch (error) {
    const details = { operation: "liberty.interfaces.extract", code: "liberty.interface-extraction-failed",
      fileName: argv[0], result: "extraction-failed", error };
    const log = createProcessLog({ capacity: 1 });
    const diagnostic = log.append({ level: "error", phase: "parse", message: "Liberty interface extraction failed", details });
    if (logProcess) writeProcessLogSafely(logProcess, "error", "parse", diagnostic.message, details);
    return { exitCode: 1, output: { status: "error", diagnostic } };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { exitCode, output } = await runLibertyInterfaceExtraction(process.argv.slice(2));
  process.stdout.write(JSON.stringify(output, null, 2) + "\n"); process.exitCode = exitCode;
}
