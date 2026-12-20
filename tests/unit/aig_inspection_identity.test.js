import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigQuery, buildAigSearchIndex, searchAigIndex } from "../../src/domains/aig/aig_query.js";
import { analyzeAigStructure } from "../../src/domains/aig/structure_analysis.js";
import { createStructureQuery } from "../../src/domains/aig/structure_query.js";
import { renderAigInspector, renderAigNavigator } from "../../src/ui/aig_panels.js";
import { renderAigStructureInspector, renderAigStructureNavigator } from "../../src/ui/aig_structure_panels.js";
import { normalizePanels } from "../../src/app/aig_panel_state.js";
import { createAigInspectionCommands } from "../../src/app/aig_inspection_commands.js";

const fixture = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8");
function read(text) {
  const document = importAigSource(text, { format: "blif" });
  const query = createAigQuery(document.model, document.analysis);
  const data = analyzeAigStructure(document.model);
  return { document, query, structure: { data, query: createStructureQuery(data) } };
}
const nodeFor = (workspace, source) => workspace.document.model.nodes.find(node =>
  node.sourceRefs.some(ref => ref.id === source && !ref.alias));
const header = (w, id, mappingIndex) => renderAigInspector(w, { selectedId: id, mappingIndex }).split("</header>")[0];

test("Inspector header copies the defining signal even when its inverse alias sorts first", () => {
  const w = read(fixture("tests/fixtures/aig/ci_metadata.blif"));
  for (const source of ["node_30", "30", "n0042"]) {
    const { id } = nodeFor(w, source);
    assert.ok(header(w, id).includes('data-aig-copy="' + source + '"'));
  }
  const helpers = read(".model aux\n.inputs a b\n.outputs y z\n.names a b y\n01 1\n10 1\n.names z\n1\n.end");
  const { nodes, edges } = helpers.document.model;
  for (const { id } of [edges[0], nodes.find(n => n.kind === "constant"), nodes.find(n => n.sourceRefs[0]?.generatedFor)]) {
    assert.ok(header(helpers, id).includes('data-aig-copy="' + id + '"'));
    assert.match(header(helpers, id), /Copy normalized ID/);
  }
});

test("positive block formulas carry an explicit binding to the complemented BLIF definition", () => {
  const w = read(".model pol\n.inputs a b c\n.outputs out\n.names a b p\n11 0\n.names p c out\n10 1\n01 1\n.end");
  const [block] = w.structure.query.list("block");
  const p = nodeFor(w, "p");
  const html = renderAigStructureInspector(w, { ...w.structure, selectedId: block.id });
  assert.ok(html.includes(p.id + " = ¬p"));
  assert.ok(html.includes("out = ¬(c ⊕ " + p.id + ")"));
  assert.ok(html.includes("XNOR2 · ¬(c ⊕ " + p.id + ")"));
  assert.equal(block.kind, "xnor");
  for (const a of [0, 1]) for (const b of [0, 1]) for (const c of [0, 1]) {
    const rootInput = a & b;
    const values = { [nodeFor(w, "c").id]: c, [p.id]: rootInput };
    const row = block.inputIds.reduce((index, id, i) => index | values[id] << i, 0);
    assert.equal((block.truthTable >>> row) & 1, c ^ (1 - rootInput));
  }
});

test("downstream MUX usages are distinct from same-root cuts and internal members", async () => {
  const w = read(fixture("examples/aig_structure_demo.blif"));
  const [mux] = w.structure.query.list("block", "mux");
  const muxHtml = renderAigStructureInspector(w, { ...w.structure, selectedId: mux.id });
  assert.ok(muxHtml.includes(mux.rootId + " = ¬y"));
  assert.match(muxHtml, /MUX2 · s \? x : q/);
  for (const kind of ["xor", "xnor"]) {
    const [block] = w.structure.query.list("block", kind);
    const html = renderAigStructureInspector(w, { ...w.structure, selectedId: block.id });
    assert.match(html, /Boundary input/);
    assert.doesNotMatch(html, /Same root/);
    assert.deepEqual(w.structure.query.relatedTo(block, "block"), [mux]);
    assert.equal(w.structure.query.blockRelation(block, mux), "boundary-input");
  }
  const block = (id, rootId, nodeIds) => ({ id, category: "block", kind: "xor", rootId, nodeIds, boundaryIds: [] });
  const [first, second, third] = [block("1", "x", ["x"]), block("2", "x", ["x", "a"]), block("3", "z", ["x", "z"])];
  const query = createStructureQuery({ blocks: { results: [first, second, third] }, reconvergence: { results: [] } });
  assert.deepEqual(query.relatedTo(first, "block").map(r => query.blockRelation(first, r)), ["same-root", "internal-member"]);
  const cuts = read(".model cuts\n.inputs a b\n.outputs y\n.names a a a1\n11 1\n.names a1 b y\n10 1\n01 1\n.end");
  for (const [workspace, relation] of [[cuts, "same-root"], [w, "boundary-input"]]) {
    const [item] = workspace.structure.query.list("block", "xor");
    const execute = createAigInspectionCommands({ read: () => workspace, readPanels: () => normalizePanels(),
      structure: { view: () => workspace.structure } });
    const result = await execute({ name: "analysis related", args: [item.id], opts: { kind: "blocks" } });
    assert.ok(result.entries.length);
    for (const row of result.entries) {
      assert.equal(row.relation, relation);
      assert.equal(row.rootId === item.rootId, relation === "same-root");
    }
  }
});

test("a saved Names choice is resolved by signal, polarity, use and node, not by a position", () => {
  const w = read(fixture("examples/aig_mapped_names.blif"));
  const rows = w.document.model.nameMappings;
  const driver = rows.find(r => r.signalId === "n3" && r.usage === "driver");
  const output = rows.find(r => r.signalId === "n3" && r.usage === "output");
  const saved = normalizePanels(JSON.parse(JSON.stringify({ inspector: { mapping: driver } }))).inspector.mapping;
  const index = w.query.mappingIndex(driver.nodeId, saved);
  assert.equal(rows[index], driver);
  assert.equal(w.query.mappingIndex(driver.nodeId, output), -1);
  assert.equal(w.query.mappingIndex(driver.nodeId, { ...driver, inverted: true }), -1);
  assert.equal(w.query.mappingIndex(driver.nodeId, { ...driver, name: "earlier" }), -1);
  assert.match(header(w, driver.nodeId, index), /demo\/neither.*Driver.*Positive/s);
  const lists = [];
  renderAigNavigator(w, { tab: "names", selectedId: driver.nodeId, mappingIndex: index, lists });
  assert.equal(lists[0].selectedIndex, index);
  const [hit] = searchAigIndex(buildAigSearchIndex(w.document.model), "demo/either");
  const other = w.query.mappingIndex(hit.id, hit.bindings[0]);
  assert.notEqual(other, index);
  assert.match(header(w, hit.id, other), /demo\/either.*Inverted/s);
});

test("structure titles, witnesses, unions, uses and related rows retain full names behind equal labels", () => {
  const w = read(".model phases\n.inputs alpha7 beta7\n.outputs out9\n.names alpha7 beta7 p\n10 1\n.names alpha7 beta7 q\n01 1\n.names p q root9\n00 1\n.names root9 out9\n1 1\n.end");
  function results(category) {
    const lists = [];
    renderAigStructureNavigator(w, { ...w.structure, category, lists });
    return lists[0];
  }
  const pairs = results("reconvergence");
  assert.equal(pairs.count, 2);
  assert.equal([0, 1].filter(i => pairs.textAt(i).includes("alpha7")).length, 1);
  for (const i of [0, 1]) {
    assert.match(pairs.renderRow(i), /(?:alpha|beta)7.*root9/);
    assert.match(pairs.textAt(i), /root9/);
  }
  const blocks = results("block");
  assert.equal(blocks.count, 1);
  assert.match(blocks.textAt(0), /root9/);
  const lists = [], selectedId = pairs.keyAt(0);
  renderAigStructureInspector(w, { ...w.structure, selectedId, lists });
  renderAigStructureInspector(w, { ...w.structure, selectedId, lists, detailSection: "union",
    detail: { id: selectedId, nodeIds: [nodeFor(w, "root9").id], edgeIds: [] } });
  renderAigStructureInspector(w, { ...w.structure, selectedId: blocks.keyAt(0), lists });
  for (const name of ["detail-witness", "detail-union", "result-related-block", "detail-uses"]) {
    const list = lists.find(item => item.id === name);
    const matches = Array.from({ length: list.count }, (_, i) => list.textAt(i));
    assert.ok(matches.some(text => text.includes(name === "detail-uses" ? "out9" : "root9")), name);
  }
});

test("source ID hits precede conflicting internal IDs and global search explains the matched field", () => {
  const w = read(fixture("examples/aig_mapped_names.blif"));
  const index = buildAigSearchIndex(w.document.model);
  for (const term of ["n1", "N1"]) {
    const [source, internal] = searchAigIndex(index, term);
    assert.equal(source.id, "n2");
    assert.match(source.detail, /Source ID/);
    assert.equal(internal.id, "n1");
    assert.match(internal.detail, /Internal ID/);
    assert.equal(searchAigIndex(index, term, 1)[0].id, "n2");
  }
  assert.match(searchAigIndex(index, "demo/input_b")[0].detail, /Mapped name/);
});
