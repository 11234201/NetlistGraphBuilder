import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { parseLiberty } from "../src/parser/liberty_parser.js";
import { createLibertyLexer } from "../src/parser/liberty_lexer.js";
import { createLibertyStatements } from "../src/parser/liberty_statements.js";
import { LIBERTY_LIMITS } from "../src/contracts/liberty.js";
import { buildLibertyModel } from "../src/infer/liberty_model.js";
import { analyzeLibertyFunction, LIBERTY_FUNCTION_LIMITS, parseLibertyFunction } from "../src/infer/liberty_function.js";
import { createProcessLog, writeProcessLogSafely } from "../src/app/processLog.js";

const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const sortedEntries = (object) => Object.entries(object).sort(([left], [right]) => compare(left, right));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const simpleKinds = new Set(["buf", "inv", "and", "nand", "or", "nor", "xor", "xnor", "mux"]);
const inventoryMaxVariables = 12;
const metadataAttributes = new Set(["clock_gating_integrated_cell", "is_clock_gating_cell", "is_macro_cell",
  "is_memory_cell", "is_filler_cell", "is_decap_cell", "is_tap_cell", "is_pad", "pad_cell",
  "clock_gate_clock_pin", "clock_gate_enable_pin", "clock_gate_test_pin", "clock_gate_out_pin", "cell_footprint"]);

/** Developer-only metadata pass. The production reader first validates the complete source.
 * Reuse its lexer/limits; retain only cell/pin attributes, never timing arrays or expressions.
 */
export function readInventoryMetadata(text, name = "library.lib") {
  const lexer = createLibertyLexer(text, name, () => syntax.lineBreak());
  const stack = [{ type: "root" }], cells = new Map();
  const opaque = [];
  let statement = [];
  // A discarded value ending at a newline must not absorb the next inventory flag.
  const syntax = createLibertyStatements({ fail: lexer.fail, startStatement() { statement = []; } });
  for (;;) {
    const token = lexer.next();
    if (token.kind === "pause") continue;
    if (token.kind === "eof") { syntax.finish(token.start); return cells; }
    syntax.token(token.kind, token.value, token.start, token.end);
    for (const frame of opaque) frame.digest.update(JSON.stringify([token.kind, token.value]));
    if (token.kind === "{") {
      const type = statement[0]?.value, parent = stack.at(-1);
      const args = statement.slice(2, -1).filter((item) => item.kind !== ",").map((item) => item.value);
      const frame = { type, cell: parent.cell };
      if (type === "cell" && parent.type === "library") {
        frame.cell = { attributes: Object.create(null), pins: Object.create(null), groups: new Set(), opaqueGroups: [] };
        cells.set(args[0], frame.cell);
      } else if (parent.type === "cell") {
        parent.cell.groups.add(type);
        if (type === "pin") frame.pinNames = args;
        if (["statetable", "memory"].includes(type)) {
          frame.digest = createHash("sha256").update(JSON.stringify(statement.map((item) => [item.kind, item.value])));
          opaque.push(frame);
        }
      }
      if (stack.length >= LIBERTY_LIMITS.maxDepth) lexer.fail("maxDepth exceeded", token.start);
      stack.push(frame); statement = [];
    } else if (token.kind === "}") {
      const frame = stack.pop();
      if (frame.digest) {
        opaque.pop();
        frame.cell.opaqueGroups.push({ type: frame.type, sha256: frame.digest.digest("hex") });
      }
      statement = [];
    } else if (token.kind === ";") {
      const frame = stack.at(-1), attribute = statement[0]?.value;
      if (frame.cell && metadataAttributes.has(attribute) && statement[1]?.kind === ":") {
        const value = statement.slice(2).map((item) => item.value).join(" ");
        if (frame.type === "cell") frame.cell.attributes[attribute] = value;
        else if (frame.type === "pin" && stack.at(-2)?.type === "cell") {
          for (const pin of frame.pinNames || []) (frame.cell.pins[pin] ||= Object.create(null))[attribute] = value;
        }
      }
      statement = [];
    } else {
      // Only a small header or a retained attribute needs its tokens kept. Unknown
      // statements may contain multi-megabyte timing arrays, so discard their values.
      if (statement.length < 2 || metadataAttributes.has(statement[0]?.value) ||
          (statement[1]?.kind === "(" && ["cell", "pin", "statetable", "memory"].includes(statement[0]?.value))) statement.push(token);
    }
  }
}

function evaluate(tree, values) {
  if (tree.operator === "constant") return tree.left;
  if (tree.operator === "pin") return values[tree.left];
  if (tree.operator === "not") return !evaluate(tree.left, values);
  if (tree.operator === "and") return evaluate(tree.left, values) && evaluate(tree.right, values);
  if (tree.operator === "or") return evaluate(tree.left, values) || evaluate(tree.right, values);
  return evaluate(tree.left, values) !== evaluate(tree.right, values);
}

// Canonical truth signatures merge equivalent PVT expressions and distinguish
// AND from OR even though both have the same connectivity. No expression is emitted.
function functionFacts(expression, names) {
  if (expression === null || expression === undefined) return null;
  const { tree, names: variables } = parseLibertyFunction(expression, new Set(names), { maxVariables: inventoryMaxVariables });
  const rows = Array.from({ length: 2 ** variables.length }, (_, mask) => evaluate(tree,
    Object.fromEntries(variables.map((name, index) => [name, Boolean(mask & (1 << index))]))));
  const dependencies = variables.filter((_, index) => rows.some((value, mask) => value !== rows[mask ^ (1 << index)]));
  const truth = Array.from({ length: 2 ** dependencies.length }, (_, mask) => {
    const values = Object.fromEntries(variables.map((name) => [name, false]));
    dependencies.forEach((name, index) => { values[name] = Boolean(mask & (1 << index)); });
    return evaluate(tree, values) ? "1" : "0";
  }).join("");
  return { dependencies, truth };
}

function signatureFunction(expression, names) {
  try { return functionFacts(expression, names); }
  catch { return { unsupportedSha256: hash(String(expression)) }; }
}

function roleForPin(pin, attributes) {
  if (pin.direction === "internal") return "internal";
  if (pin.clock || attributes?.clock_gate_clock_pin === "true") return "clock";
  if (attributes?.clock_gate_enable_pin === "true") return "enable";
  if (attributes?.clock_gate_test_pin === "true") return "test";
  return null;
}

export function describeInventoryCell(cell, metadata = { attributes: {}, pins: {}, groups: new Set() }) {
  const attributes = metadata.attributes, pins = Object.create(null), outputs = Object.create(null);
  for (const [name, pin] of sortedEntries(cell.pins)) {
    const role = roleForPin(pin, metadata.pins[name]);
    pins[name] = { direction: pin.direction, ...(role ? { role } : {}) };
  }
  for (const [name] of sortedEntries(cell.powerPins)) pins[name] = { direction: "inout", role: "power" };
  const inputNames = Object.values(cell.pins).filter((pin) => pin.direction === "input").map((pin) => pin.name);
  const outputPins = Object.values(cell.pins).filter((pin) => pin.direction === "output");
  const clockGate = attributes.is_clock_gating_cell === "true" ||
    !!(attributes.clock_gating_integrated_cell && attributes.clock_gating_integrated_cell !== "none");
  const macro = attributes.is_macro_cell === "true" || attributes.is_memory_cell === "true" ||
    attributes.is_pad === "true" || attributes.pad_cell === "true" || metadata.groups.has("memory");
  // Audited physical families still require an input-only interface. A matching
  // name with an output/state/bus never supplies evidence for this classification.
  const physicalFamily = /^(?:ANTENNA_X[1-9]\d*(?:_L)?|sg13g2_antennanp|gf180mcu_fd_sc_mcu9t5v0__antenna|sky130_fd_sc_(?:hd|hs)__(?:diode|lpflow_bleeder)_[1-9]\d*)$/.test(cell.name) ||
    /^(?:antenna(?:np)?|sky130_fd_sc_(?:hd|hs)__(?:diode|lpflow_bleeder))$/.test(attributes.cell_footprint || "");
  const physical = ["is_filler_cell", "is_decap_cell", "is_tap_cell"].some((name) => attributes[name] === "true") ||
    Object.keys(cell.pins).length === 0 || (physicalFamily && !cell.sequential.length && !cell.buses.length &&
      !metadata.groups.has("bundle") && Object.values(cell.pins).every((pin) => pin.direction === "input"));
  let kind = "blackbox", status = "unsupported", category = "unknown", reason = null;
  if (macro) { category = "macro"; reason = "macro"; }
  else if (clockGate) { status = "sequential"; category = "clock-gate"; }
  else if (metadata.groups.has("statetable")) { category = "macro"; reason = "unsupported-state-table"; }
  else if (cell.sequential.length) {
    status = "sequential";
    category = cell.sequential.some((group) => ["latch", "latch_bank"].includes(group.type)) ? "latch" : "dff";
    kind = cell.logic.kind === "dff" ? "dff" : "blackbox";
  } else if (Object.values(cell.pins).some((pin) => pin.direction === "inout" || pin.threeState !== null)) {
    status = "three-state-or-inout"; category = "tri-state";
  } else if (physical) { status = "physical-only"; category = "physical"; }
  else if (cell.buses.length || cell.logic.status === "unsupported-bundle") reason = "unsupported-bus-or-bundle";
  else if (Object.values(cell.pins).some((pin) => !["input", "output", "internal"].includes(pin.direction))) reason = "unknown-pin-direction";
  else if (!outputPins.length) reason = "no-output-function";
  else {
    try {
      for (const pin of outputPins) {
        if (pin.function === null) throw new Error("missing-output-function");
        outputs[pin.name] = functionFacts(pin.function, inputNames).dependencies;
      }
      status = "combinational";
      const classification = outputPins.length === 1 ? analyzeLibertyFunction(outputPins[0].function, inputNames) : null;
      if (Object.values(outputs).every((dependencies) => !dependencies.length)) category = "constant";
      else if (outputPins.length > 1) category = "multi-output";
      else if (simpleKinds.has(classification?.kind)) { category = "gate"; kind = classification.kind; }
      else category = "complex";
      if (kind === "mux" && classification.selectPin && pins[classification.selectPin]) pins[classification.selectPin].role = "select";
    } catch (error) {
      reason = error.message;
      // Partial function knowledge must not accidentally become a complete cell.
      for (const name of Object.keys(outputs)) delete outputs[name];
    }
  }
  const knownNames = [...Object.keys(cell.pins), ...cell.sequential.flatMap((group) => group.args)];
  const semantic = {
    pins,
    functions: Object.fromEntries(sortedEntries(cell.pins).map(([name, pin]) => [name, {
      function: signatureFunction(pin.function, knownNames), threeState: signatureFunction(pin.threeState, knownNames)
    }])),
    sequential: cell.sequential.map((group) => ({ type: group.type, args: group.args,
      attributes: Object.fromEntries(sortedEntries(group.attributes).map(([name, value]) =>
        [name, signatureFunction(value, knownNames)])) })),
    classification: { kind, status, category },
    opaqueGroups: metadata.opaqueGroups || [],
    bus: cell.buses.map((bus) => ({ name: bus.name, from: bus.from, to: bus.to, members: bus.members }))
  };
  return { facts: { kind, status, category, pins, outputs: Object.fromEntries(sortedEntries(outputs)) },
    semanticSha256: hash(JSON.stringify(semantic)), pinCount: Object.keys(pins).length, reason };
}

function readEntries(manifest, baseDirectory) {
  const entries = Array.isArray(manifest) ? manifest : manifest?.libraries;
  if (!Array.isArray(entries)) throw new TypeError("Manifest requires a libraries array");
  return entries.map((entry, index) => {
    if (!entry || typeof entry.family !== "string" || !entry.family.trim() || typeof entry.path !== "string" || !entry.path ||
        (entry.includeBuiltin !== undefined && typeof entry.includeBuiltin !== "boolean")) {
      throw new TypeError(`Invalid manifest entry ${index}: family, path and boolean includeBuiltin are required`);
    }
    if (entry.inventoryClass !== undefined && !["standard-cell", "test-or-macro"].includes(entry.inventoryClass)) {
      throw new TypeError(`Invalid inventoryClass at entry ${index}`);
    }
    return { family: entry.family, path: resolve(baseDirectory, entry.path), includeBuiltin: entry.includeBuiltin !== false,
      inventoryClass: entry.inventoryClass || "standard-cell", ...(entry.license ? { license: entry.license } : {}),
      ...(entry.source ? { source: entry.source } : {}) };
  }).sort((left, right) => compare(left.family, right.family) || compare(left.path, right.path));
}

function logFailure(log, error, context, logProcess) {
  const details = { operation: "cell-library.inventory", code: "cell-library.inventory-failed", ...context, error };
  const entry = { level: "error", phase: "parse", message: "Cell library inventory failed", details };
  const result = log.append(entry);
  if (logProcess) writeProcessLogSafely(logProcess, entry.level, entry.phase, entry.message, details);
  return result;
}

function count(values) {
  const counts = Object.create(null);
  for (const value of values) counts[value] = (counts[value] || 0) + 1;
  return Object.fromEntries(sortedEntries(counts));
}

function summarize(files, definitions, conflicts) {
  const good = files.filter((file) => file.status === "ok"), uniqueBlobs = new Map();
  for (const file of good) uniqueBlobs.set(file.contentSha256, file);
  return {
    files: files.length, parsedFiles: good.length, failedFiles: files.length - good.length,
    standardCellFiles: files.filter((file) => file.inventoryClass === "standard-cell").length,
    testOrMacroFiles: files.filter((file) => file.inventoryClass === "test-or-macro").length,
    includeBuiltinFiles: files.filter((file) => file.includeBuiltin).length,
    excludedBuiltinFiles: files.filter((file) => !file.includeBuiltin).length,
    uniqueFileBlobs: new Set(files.map((file) => file.fileSha256).filter(Boolean)).size,
    uniqueContentBlobs: new Set(files.map((file) => file.contentSha256).filter(Boolean)).size,
    parsedContentBlobs: uniqueBlobs.size,
    definitions: definitions.length, uniqueContentDefinitions: [...uniqueBlobs.values()].reduce((sum, file) => sum + file.cellCount, 0),
    uniqueExactTypes: new Set(definitions.map((definition) => definition.name)).size,
    semanticConflicts: conflicts.length,
    statusCounts: count(definitions.map((definition) => definition.facts.status)),
    categoryCounts: count(definitions.map((definition) => definition.facts.category)),
    gateKindCounts: count(definitions.map((definition) => definition.facts.kind))
  };
}

/** Parse each unique content blob once; preserve every source path/corner in the report. */
export async function inventoryCellLibraries(manifest, { baseDirectory = process.cwd(), logProcess } = {}) {
  const entries = readEntries(manifest, baseDirectory), cache = new Map(), files = [], definitions = [], byType = new Map();
  const log = createProcessLog({ capacity: LIBERTY_LIMITS.maxDiagnostics });
  for (const entry of entries) {
    const file = { ...entry, status: "error" };
    files.push(file);
    try {
      const info = await stat(entry.path);
      file.bytes = info.size;
      if (info.size > LIBERTY_LIMITS.maxBytes) {
        const digest = createHash("sha256");
        for await (const chunk of createReadStream(entry.path)) digest.update(chunk);
        file.fileSha256 = digest.digest("hex");
        if (!entry.path.endsWith(".gz")) Object.assign(file, { contentBytes: info.size, contentSha256: file.fileSha256 });
        throw new Error("maxBytes exceeded before reading library");
      }
      const bytes = await readFile(entry.path);
      const content = entry.path.endsWith(".gz") ? gunzipSync(bytes, { maxOutputLength: LIBERTY_LIMITS.maxBytes }) : bytes;
      if (content.length > LIBERTY_LIMITS.maxBytes) throw new Error("maxBytes exceeded after decompression");
      Object.assign(file, { bytes: bytes.length, contentBytes: content.length, fileSha256: hash(bytes), contentSha256: hash(content) });
      let cached = cache.get(file.contentSha256);
      if (!cached) {
        const text = content.toString("utf8"), parsed = parseLiberty(text, { name: entry.path }), model = buildLibertyModel(parsed);
        const metadata = readInventoryMetadata(text, entry.path);
        cached = { libraries: model.libraries.map((library) => ({ name: library.name, attributes: library.attributes })),
          cells: sortedEntries(model.cells).map(([name, cell]) => ({ name, ...describeInventoryCell(cell, metadata.get(name)) })),
          parserDiagnostics: model.diagnostics.map(({ code, cellName, span }) => ({ code, cellName, span })) };
        cache.set(file.contentSha256, cached);
      }
      Object.assign(file, { status: "ok", libraries: cached.libraries, cellCount: cached.cells.length,
        pinCount: cached.cells.reduce((sum, cell) => sum + cell.pinCount, 0),
        categoryCounts: count(cached.cells.map((cell) => cell.facts.category)),
        statusCounts: count(cached.cells.map((cell) => cell.facts.status)),
        gateKindCounts: count(cached.cells.map((cell) => cell.facts.kind)),
        unsupported: cached.cells.filter((cell) => cell.reason).map(({ name, reason }) => ({ name, reason })),
        parserDiagnostics: cached.parserDiagnostics });
      for (const cell of cached.cells) {
        const definition = { ...cell, family: entry.family, path: entry.path, includeBuiltin: entry.includeBuiltin,
          inventoryClass: entry.inventoryClass, contentSha256: file.contentSha256 };
        definitions.push(definition);
        if (!byType.has(cell.name)) byType.set(cell.name, []);
        byType.get(cell.name).push(definition);
      }
    } catch (error) {
      file.diagnostic = logFailure(log, error, { fileName: entry.path, family: entry.family, result: "file-excluded" }, logProcess);
    }
  }
  const catalog = Object.create(null), conflicts = [];
  for (const [name, variants] of [...byType].sort(([left], [right]) => compare(left, right))) {
    const signatures = new Set(variants.map((variant) => variant.semanticSha256));
    if (signatures.size > 1) {
      conflicts.push({ name, variants: [...signatures].sort().map((semanticSha256) => ({ semanticSha256,
        sources: variants.filter((variant) => variant.semanticSha256 === semanticSha256)
          .map(({ family, path }) => ({ family, path })) })) });
      continue;
    }
    const eligible = variants.filter((variant) => variant.includeBuiltin && variant.inventoryClass === "standard-cell");
    if (!eligible.length) continue;
    catalog[name] = { ...eligible[0].facts, sourceFamilies: [...new Set(eligible.map((variant) => variant.family))].sort() };
  }
  const families = Object.create(null);
  for (const family of [...new Set(entries.map((entry) => entry.family))].sort()) {
    families[family] = summarize(files.filter((file) => file.family === family), definitions.filter((definition) => definition.family === family),
      conflicts.filter((conflict) => conflict.variants.some((variant) => variant.sources.some((entry) => entry.family === family))));
  }
  if (conflicts.length) log.append({ level: "warning", phase: "parse", message: "Conflicting cell types excluded from builtin catalog",
    details: { operation: "cell-library.inventory", code: "cell-library.semantic-conflict", count: conflicts.length,
      cellNames: conflicts.slice(0, 20).map((conflict) => conflict.name), result: "conflicts-excluded" } });
  const summary = summarize(files, definitions, conflicts);
  const report = { schemaVersion: 1, status: summary.failedFiles ? "error" : conflicts.length ? "partial" : "ok",
    summary: { ...summary, catalogTypes: Object.keys(catalog).length,
      catalogStatusCounts: count(Object.values(catalog).map((cell) => cell.status)),
      catalogCategoryCounts: count(Object.values(catalog).map((cell) => cell.category)),
      catalogGateKindCounts: count(Object.values(catalog).map((cell) => cell.kind)) },
    families, files, conflicts, diagnostics: log.entries(),
    countSemantics: "definitions/counts include every parsed file entry; blob counts include hashed failed files; parsedContentBlobs/uniqueContentDefinitions count parsed content only; uniqueExactTypes counts parsed exact names; conflicts span all parsed inputs, including excluded files",
    limits: { ...LIBERTY_LIMITS, function: { ...LIBERTY_FUNCTION_LIMITS, maxVariables: inventoryMaxVariables } },
    limitations: ["Only the existing bounded Liberty/function reader's supported subset is interpreted.",
      "No timing, power, function expressions or truth tables are included in the builtin catalog.",
      "Unsupported functions, sequential cells, clock gates, macros, tri-state/inout cells and partial interfaces never gain combinational dependencies."] };
  return { report, catalog };
}

export function serializeBuiltinCellCatalog(catalog, conflicts = [], provenance = {}) {
  // JSON.parse preserves an exact cell named __proto__ rather than changing an object prototype.
  return "// Generated by tools/inventory_cell_libraries.mjs; minimal verified interface/dependency facts.\n" +
    "// Source expressions, timing and power tables are intentionally absent.\n" +
    `export const builtinCellCatalog = JSON.parse(${JSON.stringify(JSON.stringify(catalog))});\n` +
    `export const builtinCellConflicts = ${JSON.stringify([...new Set(conflicts.map((conflict) => typeof conflict === "string" ? conflict : conflict.name))].sort())};\n` +
    `export const builtinCellCatalogProvenance = ${JSON.stringify(provenance)};\n`;
}

/** Restrict an already verified, semantically merged catalog by its source evidence.
 * This cannot add facts or revive conflicts: retained facts are copied unchanged,
 * and a shared entry keeps only the admitted attribution. Raw-library rebuilds
 * should apply the same family selection through manifest includeBuiltin flags.
 */
export function selectBuiltinCellCatalogFamilies(catalog, allowedFamilies) {
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog) ||
      !Array.isArray(allowedFamilies) || allowedFamilies.some((family) => typeof family !== "string" || !family)) {
    throw new TypeError("A verified catalog and explicit allowed family array are required");
  }
  const allowed = new Set(allowedFamilies), selected = Object.create(null);
  for (const [name, facts] of sortedEntries(catalog)) {
    if (!Array.isArray(facts?.sourceFamilies) || !facts.sourceFamilies.length ||
        facts.sourceFamilies.some((family) => typeof family !== "string" || !family)) {
      throw new TypeError(`Missing source evidence for catalog entry ${name}`);
    }
    const sourceFamilies = [...new Set(facts.sourceFamilies.filter((family) => allowed.has(family)))].sort();
    if (sourceFamilies.length) selected[name] = { ...facts, sourceFamilies };
  }
  return selected;
}

function parseArgs(argv) {
  const options = Object.create(null);
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    if (!["--manifest", "--output", "--catalog"].includes(name) || !argv[index + 1] || options[name]) {
      throw new Error("Usage: node tools/inventory_cell_libraries.mjs --manifest manifest.json --output report.json [--catalog catalog.js]");
    }
    options[name] = resolve(argv[index + 1]);
  }
  if (!options["--manifest"] || !options["--output"]) throw new Error("--manifest and --output are required");
  if (new Set(Object.values(options)).size !== Object.values(options).length) throw new Error("Manifest, report and catalog paths must differ");
  return options;
}

/** Sole CLI failure boundary, preserving the original error and bounded Process Log details. */
export async function runCellLibraryInventory(argv, { logProcess } = {}) {
  let options;
  try {
    options = parseArgs(argv);
    const manifestText = await readFile(options["--manifest"], "utf8"), manifest = JSON.parse(manifestText);
    const inputPaths = new Set(readEntries(manifest, dirname(options["--manifest"])).map((entry) => entry.path));
    if (inputPaths.has(options["--output"]) || inputPaths.has(options["--catalog"])) {
      throw new Error("Report and catalog paths must not overwrite a source library");
    }
    const result = await inventoryCellLibraries(manifest, { baseDirectory: dirname(options["--manifest"]), logProcess });
    const reportText = `${JSON.stringify(result.report, null, 2)}\n`;
    await writeFile(options["--output"], reportText);
    if (!result.report.summary.failedFiles && options["--catalog"]) {
      await writeFile(options["--catalog"], serializeBuiltinCellCatalog(result.catalog, result.report.conflicts,
        { schemaVersion: 1, manifestSha256: hash(manifestText), reportSha256: hash(reportText) }));
    }
    return { exitCode: result.report.summary.failedFiles ? 1 : 0,
      output: { status: result.report.status, summary: result.report.summary, reportPath: options["--output"],
        catalogPath: result.report.summary.failedFiles ? null : options["--catalog"] || null,
        diagnostics: result.report.diagnostics } };
  } catch (error) {
    const log = createProcessLog({ capacity: 1 });
    const diagnostic = logFailure(log, error, { fileName: options?.["--manifest"], result: "inventory-failed" }, logProcess);
    return { exitCode: 1, output: { status: "error", diagnostic } };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { exitCode, output } = await runCellLibraryInventory(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  process.exitCode = exitCode;
}
