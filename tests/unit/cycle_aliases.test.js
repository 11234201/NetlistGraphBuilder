import test from "node:test";
import assert from "node:assert/strict";
import { createGraphAliasIndex, normalizeGraphAliases } from "../../src/analysis/aliasNormalizer.js";
import { createCellRecognitionReporter } from "../../src/app/cell_recognition_log.js";
import { buildModuleFullGraph } from "../../src/app/moduleWorkspace.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createWorkspaceArtifactCache } from "../../src/app/workspaceArtifactCache.js";
import { sourceIndex } from "../../src/domains/netlist/reconvergence_scope.js";
import { netlistPathIndex } from "../../src/domains/netlist/show_path.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const module = parseVerilog(`module top(input a,output y,z);
  wire x,w,p;
  assign x=w;
  assign w=x;
  assign z=x;
  assign p=a;
  assign y=p;
endmodule`).modules[0];
const hidden = { showAliases: false };

test("only the circular assigns and their dependents remain visible in a mixed graph", () => {
  const raw = buildModuleFullGraph({ module, showAliases: true });
  const original = structuredClone(raw);
  assert.equal(normalizeGraphAliases(raw, { showAliases: true }), raw);
  for (const graph of [raw, { ...raw, nodes: [...raw.nodes].reverse(), edges: [...raw.edges].reverse() }]) {
    const folded = normalizeGraphAliases(graph, hidden);
    assert.deepEqual(folded.aliases.map(alias => alias.lhs).sort(), ["p", "y"]);
    assert.deepEqual(folded.nodes.filter(n => n.kind === "assign").map(n => n.ref.lhs).sort(), ["w", "x", "z"]);
    assert.deepEqual(folded.edges.find(edge => edge.target === "output:y").collapsedAliasNodeIds, ["assign:y:p", "assign:p:a"]);
    assert.equal(folded.diagnostics.length, 1);
    const [diagnostic] = folded.diagnostics;
    assert.equal(diagnostic.cycleNodes, 2);
    assert.equal(diagnostic.cycleCount, 1);
    assert.equal(diagnostic.net, "w");
    assert.equal(diagnostic.span.line, 4);
    assert.equal(createGraphAliasIndex(folded, { foldedOnly: true }).has("x"), false);
    assert.equal(createGraphAliasIndex(folded).has("x"), true);
    const index = netlistPathIndex(folded);
    const unaffected = index.query({ enabled: true, starts: ["input:a"], ends: ["output:y"] });
    assert.equal(unaffected.status, "complete");
    assert.deepEqual(unaffected.nets, new Set(["a", "p", "y"]));
    const affected = index.query({ enabled: true, starts: [], ends: ["output:z"] });
    assert.equal(affected.status, "partial");
    assert.deepEqual(affected.reasons, ["structural-cycle"]);
    assert.equal(affected.unknownDistanceCount, 2);
    assert.deepEqual(affected.nets, new Set(["w", "x", "z"]));
  }
  assert.deepEqual(raw, original);
});

test("old archive projection retains all assign IDs and cannot contaminate the current full-graph cache", () => {
  for (const firstLegacy of [true, false]) {
    const options = { module, builtinCellRecognition: false, artifactCache: createWorkspaceArtifactCache(),
      artifactIdentity: { documentId: "test", sourceRevision: 1, sessionId: "single" } };
    for (const legacy of [firstLegacy, !firstLegacy, firstLegacy]) {
      const graph = buildModuleFullGraph({ ...options, preserveLegacyProjection: legacy });
      assert.equal(graph.nodes.filter(node => node.kind === "assign").length, legacy ? 5 : 3);
      assert.equal(graph.aliases.length, legacy ? 0 : 2);
    }
  }
});

test("long chains and independent rings bound predecessor reads and share fanout provenance", () => {
  const length = 20000;
  let reads = 0;
  const nodes = Array.from({ length: length + 3 }, (_, id) => ({ id, kind: "assign" }));
  const edges = Array.from({ length }, (_, target) => ({ target, get source() {
    assert.ok(++reads < 4 * length);
    return target - 1;
  } }));
  edges.push({ source: length, target: length }, { source: length + 1, target: length + 2 },
    { source: length + 2, target: length + 1 });
  for (let i = 0; i < 200; ++i) edges.push({ id: "load" + i, target: "sink" + i, source: length - 1 });
  const graph = normalizeGraphAliases({ nodes: nodes.reverse(), edges }, hidden);
  assert.equal(graph.nodes.length, 3);
  assert.equal(graph.aliases.length, length);
  assert.equal(graph.diagnostics.length, 1);
  assert.equal(graph.diagnostics[0].cycleCount, 2);
  assert.equal(graph.diagnostics[0].cycleNodes, 3);
  const loads = graph.edges.filter(edge => edge.source === -1);
  assert.equal(loads.length, 200);
  assert.equal(loads[0].collapsedAliasNodeIds.length, length);
  assert.ok(loads.every(edge => edge.collapsedAliasNodeIds === loads[0].collapsedAliasNodeIds));
});

test("a load at every step shares linear ancestry and preserves downstream driver uncertainty", () => {
  const length = 12000;
  const nodes = [{ id: "in", kind: "input" }, { id: "loop", kind: "assign" }];
  const edges = [{ source: "loop", target: "loop", net: "loop" }];
  for (let i = 0; i < length; i++) {
    const id = "a" + i, previous = i === 0 ? "in" : "a" + (i - 1);
    nodes.push({ id, kind: "assign", ref: { lhs: id, rhs: previous } }, { id: "out" + i, kind: "output" });
    edges.push({ id: "drive" + i, source: previous, sourcePin: "Y", target: id, net: previous },
      { id: "load" + i, source: id, target: "out" + i, net: id });
  }
  const graph = normalizeGraphAliases({ nodes, edges, ambiguousAliasInputs: ["a3"] }, hidden);
  assert.equal(graph.collapsedAliasParents.length, length - 1);
  assert.ok(graph.edges.every(e => !e.collapsedAliasNodeIds));
  const copy = structuredClone(graph);
  copy.collapsedAliasParents.reverse();
  const { uncertain } = sourceIndex(copy);
  for (const [i, edge] of copy.edges.slice(1).entries()) {
    assert.equal(edge.source, "in");
    assert.equal(edge.sourcePin, "Y");
    assert.equal(edge.collapsedAliasHead, "a" + i);
    assert.equal(uncertain(edge), i >= 3);
  }
});

test("circular alias warnings deduplicate per committed view and preserve source details through JSONL", () => {
  const graph = buildModuleFullGraph({ module });
  const report = createCellRecognitionReporter(), log = createProcessLog();
  const write = (level, phase, message, details) => log.append({ level, phase, message, details });
  const document = { documentId: "cycle", sourceRevision: 2 };
  for (const side of [null, "left", "right"]) {
    report(write, graph, { document, side, requestId: 7 });
    report(write, graph, { document, side, requestId: 8 });
  }
  const rows = log.toJsonLines().trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(rows.map(row => row.details.side), [null, "left", "right"]);
  for (const { level, details } of rows) {
    assert.equal(level, "warning");
    assert.equal(details.requestId, 7);
    assert.equal(details.documentRevision, 2);
    assert.equal(details.operation, "netlist.connections.resolve");
    assert.equal(details.code, "netlist.connections-partial");
    assert.equal(details.diagnostics[0].code, "alias-cycle");
    assert.equal(details.diagnostics[0].cycleCount, 1);
    assert.equal(details.diagnostics[0].cycleNodes, 2);
    assert.equal(details.diagnostics[0].span.line, 4);
  }
  assert.doesNotThrow(() => report(() => { throw new Error("sink failed"); }, graph, { document: { sourceRevision: 3 } }));
});
