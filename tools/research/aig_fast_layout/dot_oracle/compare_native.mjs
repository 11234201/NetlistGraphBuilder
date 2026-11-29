import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { createProcessLog } from "../../../../src/app/processLog.js";
import { sha256 } from "../../aig_dot_baseline/validation.mjs";
import { GRAPHVIZ_SERIALIZATION, compareSerializedValue } from "./serialization_precision.mjs";

try {
  const [nativePath, wasmPath] = process.argv.slice(2);
  assert.ok(nativePath && wasmPath, "Usage: compare_native.mjs NATIVE.json WASM_PHASE/nodes.json");
  const nativeBytes = await readFile(nativePath), wasmBytes = await readFile(wasmPath);
  const native = JSON.parse(nativeBytes), wasm = JSON.parse(wasmBytes);
  assert.ok(["aig-dot-native-oracle.v1", "aig-dot-native-oracle.v2"].includes(native.schema));
  assert.equal(wasm.schema, "aig-dot-phase-oracle.v1");
  assert.ok(["1", "2", "3", "full"].includes(native.oraclePhase));
  assert.equal(native.graphvizVersion, wasm.graphvizVersion);
  assert.equal(native.graphvizVersion, "16.1.0");
  assert.equal(native.oraclePhase, wasm.oraclePhase);
  assert.match(native.inputSha256 || "", /^[0-9a-f]{64}$/, "Use run_native.mjs to attest the original input");
  assert.equal(native.inputSha256, wasm.dotSha256, "Native and WASM must use the same DOT bytes");
  assert.equal(sha256(await readFile(native.fileName)), native.inputSha256, "Native input has changed since capture");
  assert.ok(Array.isArray(native.nodes) && Array.isArray(wasm.nodes));
  assert.equal(new Set(native.nodes.map(node => node.id)).size, native.nodes.length, "Duplicate native IDs");
  assert.equal(new Set(wasm.nodes.map(node => node.id)).size, wasm.nodes.length, "Duplicate WASM IDs");
  const positionsComparable = ["3", "full"].includes(wasm.oraclePhase);
  assert.equal(wasm.scope?.positionsValid, positionsComparable);
  assert.equal(native.positionsValid, positionsComparable);
  for (const node of [...native.nodes, ...wasm.nodes]) {
    assert.ok(typeof node.id === "string" && node.id.length > 0, "Invalid semantic ID");
    if (wasm.oraclePhase !== "full") assert.ok(Number.isSafeInteger(node.rank) && node.rank >= 0, "Invalid rank");
    if (["2", "3"].includes(wasm.oraclePhase)) assert.ok(Number.isSafeInteger(node.order) && node.order >= 0, "Invalid order");
    if (positionsComparable) {
      assert.ok(Number.isFinite(node.position?.x) && Number.isFinite(node.position?.y), "Invalid finite position");
      assert.ok(Number.isFinite(node.widthInches) && node.widthInches > 0 && Number.isFinite(node.heightInches) && node.heightInches > 0, "Invalid positive node size");
    }
  }
  const index = new Map(native.nodes.map(node => [node.id, node]));
  assert.deepEqual([...index.keys()].sort(), wasm.nodes.map(node => node.id).sort(), "Native and WASM semantic IDs differ");
  let rankDifferences = 0, orderDifferences = 0, maxPositionDifference = 0, maxSizeDifferenceInches = 0;
  let positionQuantizationMismatches = 0, sizeQuantizationMismatches = 0, literalNodeCount = 0;
  let largestPositionDifference = null, largestSizeDifference = null;
  const differences = [];
  for (const expected of wasm.nodes) {
    const actual = index.get(expected.id);
    if (Object.hasOwn(expected, "rank") && expected.rank !== actual.rank) rankDifferences++;
    if (Object.hasOwn(expected, "order") && expected.order !== actual.order) orderDifferences++;
    if (expected.position) {
      const literals = expected.serialized?.position.split(",");
      if (expected.serialized) { assert.equal(literals.length, 2); literalNodeCount++; }
      for (const [index, axis] of ["x", "y"].entries()) {
        const comparison = compareSerializedValue(actual.position[axis], expected.position[axis], literals?.[index]);
        maxPositionDifference = Math.max(maxPositionDifference, comparison.difference);
        if (!largestPositionDifference || comparison.difference > largestPositionDifference.difference)
          largestPositionDifference = { id: expected.id, axis, ...comparison };
        if (!comparison.compatible) {
          positionQuantizationMismatches++;
          if (differences.length < 12) differences.push({ id: expected.id, field: axis, ...comparison });
        }
      }
      for (const field of ["widthInches", "heightInches"]) {
        const comparison = compareSerializedValue(actual[field], expected[field], expected.serialized?.[field]);
        maxSizeDifferenceInches = Math.max(maxSizeDifferenceInches, comparison.difference);
        if (!largestSizeDifference || comparison.difference > largestSizeDifference.difference)
          largestSizeDifference = { id: expected.id, field, ...comparison };
        if (!comparison.compatible) {
          sizeQuantizationMismatches++;
          if (differences.length < 12) differences.push({ id: expected.id, field, ...comparison });
        }
      }
    }
  }
  process.stdout.write(JSON.stringify({ schema: "aig-dot-native-wasm-comparison.v2", oraclePhase: wasm.oraclePhase,
    inputSha256: native.inputSha256, nativeJsonSha256: sha256(nativeBytes), wasmJsonSha256: sha256(wasmBytes),
    comparisonFiles: { "compare_native.mjs": sha256(await readFile(new URL("./compare_native.mjs", import.meta.url))),
      "serialization_precision.mjs": sha256(await readFile(new URL("./serialization_precision.mjs", import.meta.url))) },
    nodes: index.size, identitiesEqual: true, rankDifferences, orderDifferences, maxPositionDifference,
    maxSizeDifferenceInches, positionQuantizationMismatches, sizeQuantizationMismatches,
    largestPositionDifference, largestSizeDifference, examples: differences,
    serializationPolicy: { ...GRAPHVIZ_SERIALIZATION, literalNodeCount,
      legacyNumericNodes: positionsComparable ? wasm.nodes.length - literalNodeCount : 0,
      method: "Per-value rounding intervals; asymmetric at powers of ten; zero is exact. Boundary inclusivity does not distinguish printf tie-breaking." },
    positionsComparable, sizesComparable: positionsComparable,
    note: "Quantization compatibility is weaker than internal double equality. Legacy normalized records preserve each five-digit numeric center; new captures also retain original literals. Native remains diagnostic; virtual-node equality and performance are not established." }, null, 2) + "\n");
  if (rankDifferences || orderDifferences || positionQuantizationMismatches || sizeQuantizationMismatches) process.exitCode = 1;
} catch (error) {
  const log = createProcessLog({ capacity: 10 });
  log.append({ level: "error", phase: "layout", message: "Native/WASM oracle comparison failed",
    details: { operation: "aig-dot-native-comparison", code: "AIG_DOT_NATIVE_COMPARISON_FAILED", error } });
  process.stderr.write(log.toJsonLines() + "\n"); process.exitCode = 1;
}
