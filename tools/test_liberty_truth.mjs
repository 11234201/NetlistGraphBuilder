import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseLiberty } from "../src/parser/liberty_parser.js";
import { buildLibertyModel } from "../src/infer/liberty_model.js";
import { LIBERTY_FUNCTION_LIMITS } from "../src/infer/liberty_function.js";
import { createProcessLog, writeProcessLogSafely } from "../src/app/processLog.js";

const compoundKinds = new Set(["ao", "oa", "aoi", "oai"]);
const primitiveKinds = new Set(["buf", "inv", "and", "nand", "or", "nor", "xor", "xnor", "mux"]);

function verifyTable(table) {
  assert.ok(table && Array.isArray(table.variables), "Output has no independent variables");
  const { variables, truth } = table;
  assert.ok(variables.length <= LIBERTY_FUNCTION_LIMITS.maxVariables, "Independent truth table exceeds the runtime variable budget");
  assert.equal(new Set(variables).size, variables.length, "Independent variables must be unique");
  assert.ok(variables.every((name) => typeof name === "string"), "Independent variables must be pin names");
  assert.ok(Array.isArray(truth), "Output has no independent truth table");
  assert.equal(truth.length, 2 ** variables.length, "Independent truth table must contain every assignment");
  assert.ok(truth.every((value) => typeof value === "boolean"), "Independent truth rows must be Boolean");
  return table;
}

// Reconstruct groups only from independent truth rows, never from the runtime
// parser's AST. AO uses minimal true assignments; OA uses their false dual.
function verifyCompound(kind, { variables, truth }) {
  const inverted = kind.endsWith("i"), product = kind.startsWith("oa");
  const positive = inverted ? truth.map((value) => !value) : truth;
  const full = (1 << variables.length) - 1;
  const witness = product ? positive.map((_, mask) => !positive[full ^ mask]) : positive;
  const groups = [];
  let covered = 0;
  for (let mask = 0; mask <= full; mask++) {
    if (!witness[mask]) continue;
    let minimal = true;
    for (let bits = mask; bits; bits &= bits - 1) {
      if (witness[mask ^ (bits & -bits)]) { minimal = false; break; }
    }
    if (!minimal) continue;
    assert.ok(mask !== 0 && (covered & mask) === 0, `Incorrect ${kind} classification: groups must be nonempty and disjoint`);
    covered |= mask;
    groups.push(mask);
  }
  assert.ok(groups.length >= 2 && groups.some((mask) => (mask & (mask - 1)) !== 0),
    `Incorrect ${kind} classification: expected at least two groups and a compound term`);
  assert.equal(covered, full, `Incorrect ${kind} classification: groups must cover every variable`);
  assert.ok(truth.every((value, mask) => {
    const rebuilt = product ? groups.every((group) => (mask & group) !== 0)
      : groups.some((group) => (mask & group) === group);
    return value === (inverted ? !rebuilt : rebuilt);
  }), `Incorrect ${kind} classification: reconstructed truth differs`);
}

function verifyRecognized(cell, expected) {
  const tables = Object.values(expected.functions);
  assert.equal(tables.length, 1, "Recognized gate must have exactly one independently evaluated output");
  const table = verifyTable(tables[0]), { variables, truth } = table;
  assert.ok(variables.every((name) => cell.pins[name]?.direction === "input"), "Independent variables must identify input pins");
  const kind = cell.logic.kind;
  if (compoundKinds.has(kind)) verifyCompound(kind, table);
  else {
    assert.ok(primitiveKinds.has(kind), `Unexpected recognized kind ${kind}`);
    const evaluate = (mask, reverseMux = false) => {
      const values = variables.map((_, index) => Boolean(mask & (1 << index)));
      if (kind === "mux") {
        assert.equal(variables.length, 3, "Mux must have two data inputs and a select");
        const select = variables.indexOf(cell.logic.selectPin);
        assert.ok(select >= 0, "Mux select must be an input");
        const data = values.filter((_, index) => index !== select);
        if (reverseMux) data.reverse();
        return data[values[select] ? 1 : 0];
      }
      const value = ["buf", "inv"].includes(kind) ? values[0] : ["and", "nand"].includes(kind) ? values.every(Boolean)
        : ["or", "nor"].includes(kind) ? values.some(Boolean) : values.filter(Boolean).length % 2 === 1;
      return ["inv", "nand", "nor", "xnor"].includes(kind) ? !value : value;
    };
    assert.ok(truth.every((value, mask) => value === evaluate(mask)) ||
      (kind === "mux" && truth.every((value, mask) => value === evaluate(mask, true))), `Incorrect ${kind} classification`);
  }
  return truth.length;
}

function verifyCell(cell, expected) {
  assert.ok(cell, "Cell is missing from parsed library");
  assert.deepEqual(Object.keys(cell.pins).sort(), Object.keys(expected.pins).sort());
  for (const [pin, value] of Object.entries(expected.pins)) {
    assert.deepEqual({ direction: cell.pins[pin].direction, function: cell.pins[pin].function, threeState: cell.pins[pin].threeState }, value);
  }
  const threeState = Object.values(expected.pins).some((pin) => pin.threeState !== null || pin.direction === "inout");
  if (threeState) {
    assert.equal(cell.logic.status, "three-state-or-inout");
    assert.equal(cell.logic.kind, "tri-state");
  } else if (expected.sequential.length) {
    assert.equal(cell.logic.status, "sequential");
    assert.ok(["dff", "latch", "sequential"].includes(cell.logic.kind));
    if (cell.logic.kind === "latch") assert.ok(cell.sequential.every((group) => ["latch", "latch_bank"].includes(group.type)));
    if (cell.logic.kind === "dff") assert.ok(cell.sequential.length === 1 && cell.sequential[0].type === "ff");
  } else if (cell.logic.status === "recognized") return verifyRecognized(cell, expected);
  else if (cell.logic.status === "constant") {
    assert.equal(cell.logic.kind, "constant");
    const tables = Object.values(expected.functions);
    assert.equal(tables.length, 1);
    const { variables, truth } = verifyTable(tables[0]);
    assert.equal(variables.length, 0, "Constant output cannot depend on an input");
    assert.equal(truth.length, 1);
    return truth.length;
  } else if (cell.logic.status === "complex") {
    assert.equal(cell.logic.kind, "complex");
    assert.equal(Object.keys(expected.functions).length, 1, "Complex logic has one functional output");
  } else if (cell.logic.kind === "multi-output") {
    assert.equal(cell.logic.status, "interface-only");
    const outputs = Object.values(expected.pins).filter((pin) => pin.direction === "output");
    assert.ok(outputs.length > 1 && outputs.every((pin) => typeof pin.function === "string" && pin.function.trim()),
      "Multi-output classification needs multiple defined output functions");
  } else {
    assert.equal(cell.logic.kind, "blackbox");
    assert.ok(["interface-only", "unsupported", "unsupported-bundle"].includes(cell.logic.status));
  }
  return 0;
}

function logFailure(log, error, context, logProcess) {
  const details = { operation: "liberty.truth.check", code: "liberty.truth.cell-failed", ...context, error };
  const entry = { level: "error", phase: "parse", message: "Liberty truth verification failed", details };
  const diagnostic = log.append(entry);
  if (logProcess) writeProcessLogSafely(logProcess, entry.level, entry.phase, entry.message, details);
  return diagnostic;
}

export async function runLibertyTruth(argv, { logProcess } = {}) {
  const [manifestPath, oraclePath, reportPath] = argv;
  const log = createProcessLog();
  const scope = { fileName: manifestPath, oracleFile: oraclePath, reportFile: reportPath };
  try {
    if (argv.length !== 3 || !reportPath) throw new Error("Usage: node tools/test_liberty_truth.mjs manifest.json oracle.json report.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    scope.fileName = oraclePath;
    const oracle = JSON.parse(await readFile(oraclePath, "utf8"));
    const results = [];
    for (const entry of manifest.libraries) {
      Object.assign(scope, { fileName: entry.path, library: entry.name });
      const library = buildLibertyModel(parseLiberty(await readFile(entry.path, "utf8"), { name: entry.path }));
      for (const [name, expected] of Object.entries(oracle.libraries[entry.name].cells)) {
        const cell = library.cells[name];
        const result = { library: entry.name, cell: name, status: "failed", truthRows: 0 };
        try {
          result.truthRows = verifyCell(cell, expected);
          Object.assign(result, { status: "passed", gateKind: cell.logic.kind, logicStatus: cell.logic.status });
        } catch (error) {
          const diagnostic = logFailure(log, error, { ...scope, cell: name }, logProcess);
          result.error = diagnostic.details.error?.message || diagnostic.message;
        }
        results.push(result);
      }
    }
    const summary = { types: results.length, failed: results.filter((item) => item.status !== "passed").length,
      recognized: results.filter((item) => item.logicStatus === "recognized").length,
      sequential: results.filter((item) => item.logicStatus === "sequential").length,
      truthRows: results.reduce((sum, item) => sum + item.truthRows, 0), results, diagnostics: log.entries() };
    Object.assign(scope, { fileName: reportPath, library: undefined });
    await writeFile(reportPath, JSON.stringify(summary, null, 2) + "\n");
    return { exitCode: summary.failed ? 1 : 0,
      output: { ...summary, results: summary.results.filter((item) => item.status !== "passed") } };
  } catch (error) {
    const diagnostic = logFailure(log, error, { ...scope, code: "liberty.truth.failed" }, logProcess);
    return { exitCode: 1, output: { status: "error", diagnostic } };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { exitCode, output } = await runLibertyTruth(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = exitCode;
}
