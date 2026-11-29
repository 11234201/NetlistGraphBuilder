import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { importAigSource } from "../../../../src/domains/aig/aig_import.js";
import { projectAigDot } from "../../../../src/domains/aig/aig_projection.js";
import { sha256 } from "../../aig_dot_baseline/validation.mjs";
import { runOraclePhase, ORACLE_PHASES } from "./run_phase.mjs";
import { serializationInterval, compareSerializedValue } from "./serialization_precision.mjs";

test("production WASM exposes phase rank/order and isolates incomplete placement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dot-phase-test-"));
  try {
    const text = await readFile(new URL("../../../../tests/fixtures/aig/shared_cone.blif", import.meta.url), "utf8");
    const { model } = importAigSource(text, { name: "shared_cone.blif", format: "blif" });
    const dot = projectAigDot(model, { viewStyle: "abc" });
    const results = new Map();
    for (const oraclePhase of ORACLE_PHASES) {
      const output = join(directory, oraclePhase); await mkdir(output);
      const result = await runOraclePhase({ id: "shared-blif", viewStyle: "abc", oraclePhase, output,
        model, dot, dotSha256: sha256(dot), graphvizVersion: "16.1.0" });
      assert.equal(result.status, "completed", JSON.stringify(result.error));
      assert.equal(result.logs, "");
      assert.ok(result.nodes.length > 0);
      assert.equal(result.scope.engine, "production-vendored-WASM");
      assert.equal(result.scope.internalVirtualNodesIncluded, false);
      if (["1", "2"].includes(oraclePhase)) {
        assert.equal(result.scope.positionsValid, false);
        assert.ok(result.nodes.every(node => !Object.hasOwn(node, "position")));
      }
      if (oraclePhase === "1") assert.ok(result.nodes.every(node => !Object.hasOwn(node, "order")));
      if (["2", "3"].includes(oraclePhase)) assert.ok(result.nodes.every(node => Number.isInteger(node.order)));
      if (["3", "full"].includes(oraclePhase)) for (const node of result.nodes) {
        assert.deepEqual(node.serialized.position.split(",").map(Number), [node.position.x, node.position.y]);
        assert.equal(Number(node.serialized.widthInches), node.widthInches);
        assert.equal(Number(node.serialized.heightInches), node.heightInches);
      }
      assert.ok((await readFile(join(output, "graphviz.dot"), "utf8")).includes("digraph"));
      results.set(oraclePhase, result);
    }
    const rankMap = result => result.nodes.map(({ id, rank }) => ({ id, rank }));
    assert.deepEqual(rankMap(results.get("1")), rankMap(results.get("2")));
    assert.deepEqual(rankMap(results.get("2")), rankMap(results.get("3")));
    const output = join(directory, "repeat"); await mkdir(output);
    const repeat = await runOraclePhase({ id: "shared-blif", viewStyle: "abc", oraclePhase: "full", output,
      model, dot, dotSha256: sha256(dot), graphvizVersion: "16.1.0", geometrySha256: results.get("full").geometrySha256 });
    assert.equal(repeat.status, "completed", JSON.stringify(repeat.error));
    assert.equal(repeat.frozenGeometryEqual, true);

    const invalidDot = "digraph {", invalidOutput = join(directory, "invalid"); await mkdir(invalidOutput);
    const failure = await runOraclePhase({ id: "invalid-dot", viewStyle: "abc", oraclePhase: "2", output: invalidOutput,
      model, dot: invalidDot, dotSha256: sha256(invalidDot), graphvizVersion: "16.1.0" });
    assert.equal(failure.status, "failed");
    assert.equal(failure.error.code, "AIG_DOT_ORACLE_RENDER_FAILED");
    const rows = failure.logs.trim().split("\n").map(JSON.parse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].details.operation, "aig-dot-phase-oracle");
    assert.equal(rows[0].details.caseId, "invalid-dot");
    assert.equal(rows[0].details.workerPhase, "oracle-render-2");
    assert.match(rows[0].details.error.stack, /dot_oracle[\\/]worker\.mjs/);
    assert.equal(rows[0].details.error.diagnostic.oraclePhase, "2");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("oracle CLI refuses to overwrite an existing result and preserves original failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dot-phase-existing-"));
  try {
    await writeFile(join(directory, "sentinel"), "keep");
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("./run.mjs", import.meta.url)),
      "--baseline-case", directory, "--output", directory], { encoding: "utf8" });
    assert.equal(result.status, 1);
    const entry = JSON.parse(result.stderr.trim());
    assert.equal(entry.details.operation, "aig-dot-phase-oracle-run");
    assert.equal(entry.details.error.code, "EEXIST");
    assert.deepEqual(await readdir(directory), ["sentinel"]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("native comparison rejects invalid coordinates, duplicate IDs, size changes and mismatched inputs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dot-native-compare-"));
  try {
    const inputPath = join(directory, "input.dot"), nativePath = join(directory, "native.json"), wasmPath = join(directory, "wasm.json");
    const dot = "digraph { a; }"; await writeFile(inputPath, dot);
    const node = { id: "a", rank: 0, order: 0, position: { x: 10, y: 20 }, widthInches: 1, heightInches: 0.5 };
    const native = { schema: "aig-dot-native-oracle.v1", graphvizVersion: "16.1.0", oraclePhase: "3",
      fileName: inputPath, inputSha256: sha256(dot), positionsValid: true, nodes: [node] };
    const wasm = { schema: "aig-dot-phase-oracle.v1", graphvizVersion: "16.1.0", oraclePhase: "3",
      dotSha256: sha256(dot), scope: { positionsValid: true }, nodes: [node] };
    await writeFile(wasmPath, JSON.stringify(wasm));
    const compare = async value => {
      await writeFile(nativePath, JSON.stringify(value));
      return spawnSync(process.execPath, [fileURLToPath(new URL("./compare_native.mjs", import.meta.url)), nativePath, wasmPath], { encoding: "utf8" });
    };
    assert.equal((await compare(native)).status, 0);
    const largeWasm = { ...wasm, nodes: [{ ...node, position: { x: 21937, y: 20 },
      serialized: { position: "21937,20", widthInches: "1", heightInches: "0.5" } }] };
    await writeFile(wasmPath, JSON.stringify(largeWasm));
    const rounded = await compare({ ...native, nodes: [{ ...node, position: { x: 21937.31099341056, y: 20 } }] });
    assert.equal(rounded.status, 0);
    assert.ok(JSON.parse(rounded.stdout).maxPositionDifference > 0.3);
    assert.equal(JSON.parse(rounded.stdout).positionQuantizationMismatches, 0);
    const exceedsInterval = await compare({ ...native, nodes: [{ ...node, position: { x: 21937.51, y: 20 } }] });
    assert.equal(exceedsInterval.status, 1);
    assert.equal(JSON.parse(exceedsInterval.stdout).positionQuantizationMismatches, 1);
    await writeFile(wasmPath, JSON.stringify(wasm));
    for (const changed of [
      { ...native, nodes: [{ ...node, position: { y: 20 } }] },
      { ...native, nodes: [{ ...node, widthInches: "1" }] },
      { ...native, nodes: [node, node] },
      { ...native, inputSha256: "0".repeat(64) }
    ]) {
      const result = await compare(changed);
      assert.equal(result.status, 1);
      const error = JSON.parse(result.stderr.trim());
      assert.equal(error.details.operation, "aig-dot-native-comparison");
      assert.ok(error.details.error.stack);
    }
    const changedSize = await compare({ ...native, nodes: [{ ...node, widthInches: 1.1 }] });
    assert.equal(changedSize.status, 1);
    assert.ok(JSON.parse(changedSize.stdout).maxSizeDifferenceInches > 0.09);
    const missing = spawnSync(process.execPath, [fileURLToPath(new URL("./run_native.mjs", import.meta.url)),
      "--binary", join(directory, "missing-binary"), "--input", inputPath, "--output", join(directory, "failed-native")], { encoding: "utf8" });
    assert.equal(missing.status, 1);
    const error = JSON.parse(missing.stderr.trim());
    assert.equal(error.details.operation, "aig-dot-native-run");
    assert.equal(error.details.error.code, "ENOENT");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Graphviz %.5g quantization intervals retain decade boundaries, signs and exact zero", () => {
  assert.deepEqual(serializationInterval(10000, "10000"), { lower: 9999.95, upper: 10000.5, step: 1, literal: "10000" });
  for (const value of [9999.96, 10000, 10000.49]) assert.equal(compareSerializedValue(value, 10000).compatible, true);
  for (const value of [9999.8, 10000.51]) assert.equal(compareSerializedValue(value, 10000).compatible, false);
  for (const value of [-9999.96, -10000.49]) assert.equal(compareSerializedValue(value, -10000).compatible, true);
  for (const value of [-9999.8, -10000.51]) assert.equal(compareSerializedValue(value, -10000).compatible, false);
  assert.equal(compareSerializedValue(0.00000999996, 0.00001, "1e-05").compatible, true);
  assert.equal(compareSerializedValue(0.0000099998, 0.00001, "1e-05").compatible, false);
  assert.equal(compareSerializedValue(0, 0, "0").compatible, true);
  assert.equal(compareSerializedValue(-0, 0, "-0").compatible, true);
  assert.equal(compareSerializedValue(Number.MIN_VALUE, 0, "0").compatible, false);
  assert.throws(() => serializationInterval(1.23456), /five significant/);
  assert.throws(() => serializationInterval(10000, "9999.9"), /disagrees/);
  assert.throws(() => compareSerializedValue(NaN, 1), /finite/);
});
