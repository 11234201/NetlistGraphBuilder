import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { auditNativeProper } from "../../tools/research/aig_fast_layout/dot_oracle/proper_audit.mjs";

function fixture(phase = "3") {
  const nodes = [
    { semanticId: "a", rank: 0, order: 0, nodeType: 0, weightClass: 1, leftWidth: 2, rightWidth: 2, x: 10 },
    { semanticId: null, rank: 1, order: 0, nodeType: 1, weightClass: 0, leftWidth: 13, rightWidth: 13, x: 14 },
    { semanticId: null, rank: 2, order: 0, nodeType: 1, weightClass: 0, leftWidth: 13, rightWidth: 13, x: 14 },
    { semanticId: "b", rank: 3, order: 0, nodeType: 0, weightClass: 1, leftWidth: 2, rightWidth: 2, x: 20 },
    { semanticId: "other", rank: 1, order: 1, nodeType: 0, weightClass: 0, leftWidth: 5, rightWidth: 5, x: 60 }
  ].map(({ x, ...node }, index) => ({ ...node, index, heightPoints: 10,
    ...(phase === "3" ? { position: { x, y: 100 - node.rank * 20 } } : {}) }));
  const edges = [2, 4, 2].map((weight, index) => ({ index, tail: index, head: index + 1, weight,
    count: 1, minlen: 1, xpenalty: 1, edgeType: 1, tailPortX: 0, headPortX: 0, originalEdge: 0 }));
  return { schema: "aig-dot-native-oracle.v2", graphvizVersion: "16.1.0", oraclePhase: phase,
    properGraph: { capturePoint: "before-dotneato_postprocess", captureCount: 1, positionsValid: phase === "3",
      minRank: 0, maxRank: 3, nodesep: 25, clusterCount: 0, hasLabels: 0, nodes, edges,
      ranks: [[0], [1, 4], [2], [3]].map((nodes, rank) => ({ rank, nodes })),
      originalEdges: [{ index: 0, id: "ab", source: "a", target: "b", weight: 1, count: 1, minlen: 1, firstFastEdge: 0 }] } };
}

test("proper audit independently reconstructs weighted L1, aux constants and aligned virtual chains", () => {
  const native = fixture(), before = JSON.stringify(native), report = auditNativeProper(native);
  assert.equal(report.reconstructedObjective.weightedAbsolutePortSpan, 20);
  assert.equal(report.reconstructedObjective.auxiliaryConstant, 16);
  assert.equal(report.reconstructedObjective.minimumAuxiliaryWeightedLength, 36);
  assert.equal(report.reconstructedObjective.minimumSeparationSlack, 3);
  assert.equal(report.reconstructedObjective.constraintViolationCount, 0);
  assert.equal(report.summary.alignedVirtualInteriorSegments, 1);
  assert.equal(report.summary.alignedInteriorLongEdges, 1);
  assert.equal(report.summary.unmergedWeightMismatches, 0);
  assert.equal(report.summary.unresolvedChains, 0);
  assert.equal(JSON.stringify(native), before);
});

test("phase two never invents placement; postprocess records cannot replace prepost snapshot", () => {
  const report = auditNativeProper(fixture("2"));
  assert.equal(report.reconstructedObjective.weightedAbsolutePortSpan, null);
  assert.equal(report.reconstructedObjective.constraintViolationCount, null);
  assert.equal(report.summary.alignedVirtualInteriorSegments, null);
  const bad = fixture(); bad.properGraph.capturePoint = "after-gvLayout";
  assert.throws(() => auditNativeProper(bad));
  const positioned = fixture("2"); positioned.properGraph.nodes[0].position = { x: 0, y: 0 };
  assert.throws(() => auditNativeProper(positioned));
});

test("proper audit exposes weight/constraint/owner differences instead of hiding them", () => {
  const bad = fixture(); bad.properGraph.nodes[4].position.x = 50;
  assert.equal(auditNativeProper(bad).reconstructedObjective.constraintViolationCount, 1);
  const weights = fixture(); weights.properGraph.edges[1].weight = 1;
  assert.equal(auditNativeProper(weights).summary.unmergedWeightMismatches, 1);
  const missing = fixture(); missing.properGraph.originalEdges[0].firstFastEdge = null;
  assert.equal(auditNativeProper(missing).summary.unresolvedChains, 1);
  const port = fixture(); port.properGraph.edges[0].headPortX = 2.9;
  assert.equal(auditNativeProper(port).reconstructedObjective.weightedAbsolutePortSpan, 24);
  assert.equal(auditNativeProper(port).reconstructedObjective.auxiliaryConstant, 20);
});

test("malformed identity, indexes, geometry and exhausted audit work are explicit failures", () => {
  for (const mutate of [n => n.properGraph.nodes[1].index = 0,
    n => n.properGraph.ranks[1].nodes = [1, 1], n => n.properGraph.edges[0].head = 999,
    n => n.properGraph.nodes[0].position.x = NaN, n => n.properGraph.edges[0].weight = -1]) {
    const bad = fixture(); mutate(bad); assert.throws(() => auditNativeProper(bad));
  }
  assert.throws(() => auditNativeProper(fixture(), { maxWork: 1 }), error => {
    assert.equal(error.code, "AIG_DOT_PROPER_AUDIT_BUDGET");
    assert.ok(error.diagnostic.work > error.diagnostic.maxWork); assert.match(error.stack, /proper_audit.mjs/); return true;
  });
});

test("proper audit CLI logs the original file exception once with operation and input scope", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dot-proper-audit-"));
  try {
    const input = join(directory, "absent.json"), output = join(directory, "report.json");
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../../tools/research/aig_fast_layout/dot_oracle/audit_proper.mjs", import.meta.url)), input, output], { encoding: "utf8" });
    assert.equal(result.status, 1);
    const logs = result.stderr.trim().split("\n").map(line => JSON.parse(line));
    assert.equal(logs.length, 1);
    assert.equal(logs[0].details.operation, "aig-dot-proper-audit");
    assert.equal(logs[0].details.inputPath, input);
    assert.equal(logs[0].details.error.code, "ENOENT");
    assert.match(logs[0].details.error.stack, /ENOENT/);
    assert.match(logs[0].details.location, /audit_proper.mjs/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
