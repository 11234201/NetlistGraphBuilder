import assert from "node:assert/strict";
import test from "node:test";
import { aigFeature } from "../../src/domains/aig/aig_feature.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { analyzeAigStructure } from "../../src/domains/aig/structure_analysis.js";

function repeatedInputs(depth, phase = "11", xor = false) {
  const lines = [".model repeat", xor ? ".inputs a b" : ".inputs x0", ".outputs x" + depth];
  if (xor) lines.push(".names a b x0", "10 1", "01 1");
  for (let i = 1; i <= depth; i++) {
    const source = "x" + (i - 1);
    lines.push(`.names ${source} ${source} x${i}`, phase + " 1");
  }
  return importAigSource([...lines, ".end"].join("\n")).model;
}

test("shared slots avoid rediscovering cuts on a chain with exponentially many physical paths", () => {
  const small = analyzeAigStructure(repeatedInputs(12), { blockWork: 1500 });
  assert.equal(small.status, "complete");
  assert.equal(small.blocks.rootsChecked, 12);
  const model = repeatedInputs(220);
  const data = analyzeAigStructure(model, { blockWork: 100000 });
  assert.ok(data.blocks.work < 100000);
  assert.deepEqual(data.blocks.reasons, ["block-node-limit", "cut-limit"]);
  assert.deepEqual(data.blocks.results, []);
  assert.equal(data.reconvergence.stemsChecked, 0);
  const reversed = { nodes: model.nodes.toReversed(), edges: model.edges.toReversed() };
  assert.deepEqual(analyzeAigStructure(reversed).blocks, data.blocks);
  const path = aigFeature.pathIndex(model).query({ enabled: true, ends: ["po0"] });
  assert.deepEqual([path.status, path.edgeIds.size, path.ends[0].min, path.ends[0].max],
    ["complete", 441, 220, 220]);
});

test("reusing the shared cut keeps both slots and evaluates their phases independently", () => {
  for (const [phase, expected] of [["11", 6], ["00", 9], ["01", null], ["10", null]]) {
    const model = repeatedInputs(1, phase, true);
    const root = model.edges.find(edge => edge.target === "po0").source;
    const inputs = model.edges.filter(edge => edge.target === root);
    assert.equal(inputs.length, 2);
    assert.equal(inputs[0].source, inputs[1].source);
    const data = analyzeAigStructure(model);
    assert.equal(data.status, "complete");
    const blocks = data.blocks.results.filter(block => block.rootId === root);
    assert.deepEqual(blocks.map(block => block.truthTable), expected === null ? [] : [expected]);
    if (expected !== null) {
      assert.ok(inputs.every(edge => blocks[0].edgeIds.includes(edge.id)));
      assert.deepEqual(blocks[0].inputIds, ["n1", "n2"]);
    }
  }
});

test("shared-prefix traversal still reports budget exhaustion through the structure diagnostic", () => {
  const data = analyzeAigStructure(repeatedInputs(2), { blockWork: 12 });
  assert.equal(data.status, "partial");
  assert.equal(data.blocks.status, "partial");
  const summary = aigFeature.analysisActivity.partialSummary(data);
  assert.deepEqual(summary.reasons, ["work-limit"]);
  assert.equal(summary.blockWork, 12);
});

test("a single retained cut needs no prefix scan", () => {
  const data = analyzeAigStructure(repeatedInputs(120), { cutsPerNode: 1, blockWork: 1500 });
  assert.deepEqual(data.blocks.reasons, ["cut-limit"]);
  assert.equal(data.blocks.cachedCuts, 121);
});
