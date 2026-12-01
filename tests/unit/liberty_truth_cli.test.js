import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { runLibertyTruth } from "../../tools/test_liberty_truth.mjs";

const cli = fileURLToPath(new URL("../../tools/test_liberty_truth.mjs", import.meta.url));
const pin = (direction, expression = null, threeState = null) => ({ direction, function: expression, threeState });
const scalar = (expression, truth, inputs = ["A", "B", "C"]) => ({
  pins: Object.fromEntries([...inputs.map((name) => [name, pin("input")]), ["Y", pin("output", expression)]]),
  sequential: [], functions: { Y: { variables: inputs, truth } }
});

function specimens() {
  return {
    AO: scalar("A * B + C", [false, false, false, true, true, true, true, true]),
    OA: scalar("(A + B) * C", [false, false, false, false, false, true, true, true]),
    AOI: scalar("!(A * B + C)", [true, true, true, false, false, false, false, false]),
    OAI: scalar("!((A + B) * C)", [true, true, true, true, true, false, false, false]),
    AO22: scalar("A * C + B * D", Array.from({ length: 16 }, (_, bits) =>
      (bits & 5) === 5 || (bits & 10) === 10), ["D", "C", "B", "A"]),
    INV: scalar("!A", [true, false], ["A"]),
    MUX: scalar("!C * A + C * B", [false, true, false, true, false, false, true, true]),
    COMPLEX: scalar("A * (B ^ C)", [false, false, false, true, false, true, false, false]),
    ZERO: scalar("0", [false], []),
    LATCH: { pins: { D: pin("input"), E: pin("input"), Q: pin("output", "IQ") },
      sequential: [{ type: "latch", declaration: "latch(IQ,IQN) { enable: E; data_in: D; }" }], functions: {} },
    SEQUENTIAL: { pins: { D: pin("input"), C: pin("input"), Q: pin("output", "IQ") },
      sequential: [{ type: "ff_bank", declaration: "ff_bank(IQ,IQN,2) { clocked_on: C; next_state: D; }" }], functions: {} },
    TRI: { pins: { A: pin("input"), EN: pin("input"), Y: pin("output", "A", "EN") }, sequential: [], functions: {} },
    MULTI: { pins: { A: pin("input"), B: pin("input"), Y: pin("output", "A"), Z: pin("output", "B") },
      sequential: [], functions: { Y: { variables: ["A"], truth: [false, true] }, Z: { variables: ["B"], truth: [false, true] } } }
  };
}

async function fixture(t, cells = specimens()) {
  const directory = await mkdtemp(join(tmpdir(), "ngb-liberty-truth-"));
  t.after(async () => {
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
    await rm(directory, { recursive: true, force: true });
  });
  const libraryPath = join(directory, "small.lib"), manifestPath = join(directory, "manifest.json");
  const oraclePath = join(directory, "oracle.json"), reportPath = join(directory, "report.json");
  const source = "library(fixture) {" + Object.entries(cells).map(([name, cell]) => `cell(${name}) {` +
    cell.sequential.map((group) => group.declaration).join("\n") + Object.entries(cell.pins).map(([pinName, value]) =>
      `pin(${pinName}) { direction: ${value.direction};` +
      (value.function === null ? "" : `function: "${value.function}";`) +
      (value.threeState === null ? "" : `three_state: "${value.threeState}";`) + "}").join("\n") + "}").join("\n") + "}";
  await writeFile(libraryPath, source);
  await writeFile(manifestPath, JSON.stringify({ libraries: [{ name: "small", path: libraryPath }] }));
  const oracle = { libraries: { small: { cells } } };
  const saveOracle = () => writeFile(oraclePath, JSON.stringify(oracle));
  await saveOracle();
  return { directory, libraryPath, oracle, oraclePath, reportPath, saveOracle,
    argv: [manifestPath, oraclePath, reportPath], report: async () => JSON.parse(await readFile(reportPath, "utf8")) };
}

test("Liberty truth CLI validates compound families and retains known nonprimitive categories", async (t) => {
  const sample = await fixture(t);
  const logs = [];
  const result = await runLibertyTruth(sample.argv, { logProcess: (...args) => logs.push(args) });
  assert.equal(result.exitCode, 0, JSON.stringify(result.output));
  const report = await sample.report();
  assert.equal(report.failed, 0);
  assert.equal(report.recognized, 7);
  assert.equal(report.sequential, 2);
  assert.equal(report.truthRows, 59);
  assert.deepEqual(Object.fromEntries(report.results.map((row) => [row.cell, row.gateKind])), {
    AO: "ao", OA: "oa", AOI: "aoi", OAI: "oai", AO22: "ao", INV: "inv", MUX: "mux", COMPLEX: "complex",
    ZERO: "constant", LATCH: "latch", SEQUENTIAL: "sequential", TRI: "tri-state", MULTI: "multi-output"
  });
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(logs, []);
  assert.deepEqual(result.output.results, []);
});

test("independent truth corruption rejects invalid groupings and retains original scoped errors", async (t) => {
  const sample = await fixture(t, { AO: specimens().AO });
  for (const truth of [
    [false, false, false, true, false, true, false, true], // overlapping minimal groups
    [false, false, false, true, true, true, true, false], // valid minima, invalid full reconstruction
    [false, true, true, true, true, true, true, true], // ordinary OR, no compound term
    [false, false, false, true, false, false, false, true] // missing a group/variable
  ]) {
    sample.oracle.libraries.small.cells.AO.functions.Y.truth = truth;
    await sample.saveOracle();
    const calls = [];
    const result = await runLibertyTruth(sample.argv, { logProcess: (...args) => { calls.push(args); throw new Error("sink unavailable"); } });
    assert.equal(result.exitCode, 1);
    assert.equal(result.output.failed, 1);
    const report = await sample.report();
    assert.equal(report.results[0].status, "failed");
    assert.match(report.results[0].error, /Incorrect ao classification/);
    assert.equal(report.diagnostics.length, 1);
    const entry = report.diagnostics[0];
    assert.equal(entry.level, "error");
    assert.equal(entry.phase, "parse");
    assert.equal(entry.details.operation, "liberty.truth.check");
    assert.equal(entry.details.code, "liberty.truth.cell-failed");
    assert.equal(entry.details.fileName, sample.libraryPath);
    assert.equal(entry.details.library, "small");
    assert.equal(entry.details.cell, "AO");
    assert.equal(entry.details.error.name, "AssertionError");
    assert.equal(entry.details.error.code, "ERR_ASSERTION");
    assert.match(entry.details.error.stack, /verifyCompound/);
    assert.equal(calls.length, 1);
    assert.ok(calls[0][3].error instanceof Error, "the owning boundary receives the original exception");
    assert.equal(calls[0][3].error.message, entry.details.error.message);
  }
});

test("malformed independent tables and input read failures produce structured failures", async (t) => {
  const sample = await fixture(t, { AOI: specimens().AOI });
  sample.oracle.libraries.small.cells.AOI.functions.Y.truth.pop();
  await sample.saveOracle();
  const invalid = await runLibertyTruth(sample.argv);
  assert.equal(invalid.exitCode, 1);
  assert.match((await sample.report()).results[0].error, /every assignment/);
  const failure = await runLibertyTruth([sample.argv[0], join(sample.directory, "missing.json"), sample.reportPath]);
  assert.equal(failure.exitCode, 1);
  assert.equal(failure.output.status, "error");
  assert.equal(failure.output.diagnostic.details.code, "liberty.truth.failed");
  assert.equal(failure.output.diagnostic.details.fileName, join(sample.directory, "missing.json"));
  assert.equal(failure.output.diagnostic.details.error.code, "ENOENT");
  assert.ok(failure.output.diagnostic.details.error.stack);
});

test("CLI preserves positional arguments, JSON report output and nonzero failure exit", async (t) => {
  const sample = await fixture(t, { OAI: specimens().OAI });
  sample.oracle.libraries.small.cells.OAI.functions.Y.truth = Array(8).fill(false);
  await sample.saveOracle();
  const process = spawnSync(globalThis.process.execPath, [cli, ...sample.argv], { encoding: "utf8" });
  assert.ifError(process.error);
  assert.equal(process.status, 1, process.stderr);
  const output = JSON.parse(process.stdout);
  const report = await sample.report();
  assert.equal(output.failed, 1);
  assert.equal(report.results[0].status, "failed");
  assert.deepEqual(output.diagnostics, report.diagnostics);
  assert.equal(output.diagnostics[0].details.cell, "OAI");
  assert.match(output.diagnostics[0].details.error.message, /Incorrect oai classification/);
});
