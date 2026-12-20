import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigQuery } from "../../src/domains/aig/aig_query.js";
import { queryAigView } from "../../src/domains/aig/aig_view_query.js";
import { analyzeAigStructure } from "../../src/domains/aig/structure_analysis.js";
import { createStructureQuery } from "../../src/domains/aig/structure_query.js";
import { createStructurePresentation } from "../../src/domains/aig/structure_presentation.js";
import { renderAigStructureNavigator, renderAigStructureInspector, renderAigStructureMembership } from "../../src/ui/aig_structure_panels.js";

test("block labels clear nodes across index cells and avoid labels already placed", () => {
  const nodes = [
    { id: "first", x: 100, y: 149, width: 14, height: 20 },
    { id: "second", x: 126, y: 149, width: 14, height: 20 },
    // The upper candidates start in the next 128-unit cell, just one unit away.
    { id: "obstacle", x: 95, y: 107, width: 50, height: 20 }
  ];
  const results = nodes.slice(0, 2).map(({ id }) => ({ id: "block:" + id, kind: "xor", category: "block",
    rootId: id, nodeIds: [id], boundaryIds: [] }));
  const view = { data: { blocks: { results }, reconvergence: { results: [] } } };
  const positions = (ordered) => {
    const { labels } = createStructurePresentation({ bounds: { width: 256, height: 256 }, nodes: ordered }, view);
    return [...labels.values()].map((label) => label.children[0].attributes);
  };
  const rects = positions(nodes);
  assert.equal(rects.length, 2);
  assert.deepEqual(positions([...nodes].reverse()), rects);
  const occupied = [...nodes];
  for (const box of rects) {
    for (const other of occupied) assert.ok(box.x >= other.x + other.width + 2 || other.x >= box.x + box.width + 2 ||
      box.y >= other.y + other.height + 2 || other.y >= box.y + box.height + 2, "label needs two units of clearance");
    occupied.push(box);
  }
});

test("structure panels escape source names, explain polarity, and expose partial coverage", () => {
  const imported = importAigSource(readFileSync(new URL("../fixtures/aig/structure_analysis.blif", import.meta.url), "utf8"), { name: "test.blif" });
  const data = analyzeAigStructure(imported.model), query = createStructureQuery(data);
  const source = structuredClone(imported);
  for (const node of source.model.nodes) {
    node.label = `<img src=${node.id} onerror="bad()">`;
    for (const ref of node.sourceRefs) ref.id = node.label;
  }
  const workspace = { document: source, query: createAigQuery(source.model, source.analysis) };
  const selected = data.blocks.results.find((result) => result.kind === "mux");
  const inspector = renderAigStructureInspector(workspace, { query, selectedId: selected.id });
  assert.doesNotMatch(inspector, /<img/); assert.match(inspector, /&lt;img/);
  assert.match(inspector, /Input mapping at the positive root/);
  assert.match(inspector, /Root output uses \(1\)/);
  assert.match(inspector, /inverted edge<br><code>MUX2 · &quot;&lt;img/);
  const partial = { ...data, blocks: { ...data.blocks, status: "partial", reasons: ["cut-limit"] } };
  const navigator = renderAigStructureNavigator(workspace, { data: partial, query, category: "block", status: "partial" });
  assert.match(navigator, /Partial results/); assert.match(navigator, /cuts per node/); assert.doesNotMatch(navigator, /<img/);
  const many = { ...data, blocks: { ...data.blocks, results: Array.from({ length: 250 }, (_, i) => ({ ...selected, id: `block-${i}` })) } };
  const page = renderAigStructureNavigator(workspace, { data: many, query: createStructureQuery(many), category: "block", page: 1 });
  assert.equal((page.match(/data-aig-analysis-select=/g) || []).length, 100);
  assert.match(page, /data-aig-analysis-select="block-100"/); assert.doesNotMatch(page, /data-aig-analysis-select="block-200"/);
  const lists = [];
  const navigatorHost = renderAigStructureNavigator(workspace, { data: many, query: createStructureQuery(many),
    category: "block", selectedId: "block-201", lists });
  assert.doesNotMatch(navigatorHost, /data-aig-page|data-aig-analysis-select/);
  const [results] = lists;
  assert.equal(results.count, 250);
  assert.equal(results.selectedIndex, 201);
  assert.equal(results.findKey("block-249"), 249);
  assert.equal(results.keyAt(249), "block-249");
  assert.ok(results.textAt(249).includes(selected.rootId));
  assert.doesNotMatch(results.renderRow(249), /<img/);
  const hidden = renderAigStructureNavigator(workspace, { data: many, query: createStructureQuery(many), category: "block",
    type: "xor", selectedId: "block-201" });
  assert.match(hidden, /0 of 250 candidates · 1 distinct root overall/);
  assert.match(hidden, /No matching XOR2/);
  assert.match(hidden, /data-aig-analysis-action="clear-filter"/);
  assert.match(hidden, /data-aig-analysis-action="reveal"/);
  const empty = { ...partial, status: "partial", blocks: { ...partial.blocks, results: [] } };
  const incomplete = renderAigStructureNavigator(workspace, { data: empty, query: createStructureQuery(empty), category: "block" });
  assert.match(incomplete, /Blocks \(0 found\)/);
  assert.match(incomplete, /None found in the analyzed portion/);
  assert.doesNotMatch(incomplete, /No results in the current analysis/);
});

test("Inspector resolves each receiving port and gate input, keeping internal taps separate", () => {
  const source = importAigSource(`.model phases
.inputs a b s
.outputs direct neg internal gate posmux negmux
.names a b p
10 1
.names a b q
01 1
.names p q r
00 1
.names r direct
1 1
.names r neg
0 1
.names p internal
1 1
.names r s gate
01 1
.names s a p0
00 1
.names s b p1
10 1
.names p0 p1 m
00 1
.names m posmux
1 1
.names m negmux
0 1
.end`, { name: "phases.blif" });
  const data = analyzeAigStructure(source.model), query = createStructureQuery(data);
  const workspace = { document: source, query: createAigQuery(source.model, source.analysis) };
  const inspect = (kind) => {
    const blocks = query.list("block", kind);
    assert.equal(blocks.length, 1);
    return renderAigStructureInspector(workspace, { query, selectedId: blocks[0].id });
  };
  const parity = inspect("xnor");
  assert.match(parity, /Root output uses \(3\)/);
  assert.match(parity, />direct<\/button> · output port · positive edge<br><code>XNOR2 · ¬\(a ⊕ b\)<\/code>/);
  assert.match(parity, />neg<\/button> · output port · inverted edge/);
  assert.match(parity, /input \d+ · inverted edge/);
  assert.equal(parity.match(/inverted edge<br><code>XOR2 · a ⊕ b<\/code>/g)?.length, 2, "each visible use explains its phase");
  assert.match(parity, /External uses of internal signals \(1\)/);
  assert.match(parity, />internal<\/button> · output port · positive edge<\/li>/);
  const [root] = query.list("block", "xnor");
  const focused = queryAigView({ model: source }, { mode: "focused", rootNodeIds: [root.rootId], faninDepth: 3, fanoutDepth: 0 });
  const scopedQuery = createStructureQuery(analyzeAigStructure(focused.analysisModel));
  const [scoped] = scopedQuery.list("block", "xnor");
  const scopedDetails = renderAigStructureInspector({ ...workspace, displayAnalysis: focused.analysis, visibleEdgeIds: focused.visibleEdgeIds },
    { query: scopedQuery, selectedId: scoped.id });
  assert.match(scopedDetails, /Root output uses \(0\)/);
  assert.doesNotMatch(scopedDetails, /External uses of internal signals|>direct<|>internal<|>neg</);
  const mux = inspect("mux");
  assert.match(mux, / = s \? b : a<\/p>/);
  assert.match(mux, />posmux<\/button> · output port · positive edge<br><code>MUX2 · s \? b : a<\/code>/);
  assert.match(mux, />negmux<\/button> · output port · inverted edge<br><code>MUX2 · s \? ¬b : ¬a<\/code>/);
});

test("formula and pin mapping distinguish a signal name from an operator or node number", () => {
  const source = importAigSource(`.model literal_names
.inputs ¬b 7 bus[3]
.outputs y
.names bus[3] ¬b left
01 1
.names bus[3] 7 right
11 1
.names left right y
00 0
.end`, { name: "literal_names.blif" });
  const query = createStructureQuery(analyzeAigStructure(source.model));
  const workspace = { document: source, query: createAigQuery(source.model, source.analysis) };
  const [block] = query.list("block", "mux");
  const inspector = renderAigStructureInspector(workspace, { query, selectedId: block.id });
  assert.ok(inspector.includes(' = bus[3] ? ¬&quot;7&quot; : ¬&quot;¬b&quot;</p>'));
  assert.ok(inspector.includes('MUX2 · bus[3] ? &quot;7&quot; : &quot;¬b&quot;</code>'));
  assert.match(inspector, /D0<\/code> ¬<button[^>]+>&quot;¬b&quot;<\/button>/);
});

test("the continuous uses list visits every load once in root then tap order and reuses the tap index", () => {
  const ports = Array.from({ length: 101 }, (_, i) => [`r${i}`, `t${i}`]).flat();
  const source = importAigSource([
    ".model fanout", ".inputs a b", `.outputs ${ports.join(" ")}`, ".names a b p", "10 1",
    ".names a b q", "01 1", ".names p q root", "00 1",
    ...ports.flatMap((name) => [`.names ${name.startsWith("r") ? "root" : "p"} ${name}`, "1 1"]), ".end"
  ].join("\n"), { name: "fanout.blif" });
  const query = createStructureQuery(analyzeAigStructure(source.model));
  const [block] = query.list("block", "xnor");
  const outgoing = { ...source.analysis.outgoing };
  const tapId = block.nodeIds.find((id) => id !== block.rootId && outgoing[id].length > 100);
  let reads = 0;
  outgoing[tapId] = new Proxy(outgoing[tapId], { get(target, key, receiver) {
    if (typeof key === "string" && /^\d+$/.test(key)) reads++;
    return Reflect.get(target, key, receiver);
  } });
  const workspace = { document: { ...source, analysis: { ...source.analysis, outgoing } }, query: createAigQuery(source.model, source.analysis) };
  const page = (detailPage, detailSection) => renderAigStructureInspector(workspace, { query, selectedId: block.id, detailPage, detailSection });
  const first = page(0), second = page(1), firstPassReads = reads, third = page(2);
  assert.match(first, /Root output uses \(101\)/);
  assert.match(second, /Root output uses \(101\)/);
  assert.match(second, /External uses of internal signals \(101\)/);
  const lists = [];
  renderAigStructureInspector(workspace, { query, selectedId: block.id, lists });
  const [uses] = lists;
  assert.equal(uses.count, 202);
  assert.equal(new Set(Array.from({ length: 202 }, (_, i) => uses.keyAt(i))).size, 202);
  assert.match(uses.renderRow(100), />r\d+<\/button> · output port · positive edge<br><code>XNOR2/);
  assert.match(uses.renderRow(101), />t\d+<\/button> · output port · positive edge<\/li>/);
  assert.match(uses.textAt(201), /t\d+.*output port/);
  const loads = [first, second, third].map((html) => [...html.matchAll(/>([rt]\d+)<\/button> · output port/g)].map((match) => match[1]));
  assert.deepEqual(loads.map((items) => items.length), [100, 100, 2]);
  assert.deepEqual(loads.flat().sort(), ports.sort());
  for (const [section, prefix] of [["root-uses", "r"], ["taps", "t"]]) {
    const lastPage = page(1, section);
    assert.match(lastPage, /data-aig-total="101"/);
    const receivers = [...lastPage.matchAll(/>([rt]\d+)<\/button> · output port/g)];
    assert.equal(receivers.length, 1);
    assert.ok(receivers[0][1].startsWith(prefix));
  }
  assert.equal(reads, firstPassReads, "switching sections should reuse the internal tap index");
});

test("the two witness paths and the path union expose separate complete page ranges", () => {
  const ids = (prefix, length) => Array.from({ length }, (_, i) => prefix + i);
  const paths = ["a", "b"].map((key, index) => ({ nodeIds: ids(key, 102 + index), edgeIds: ids(key + "e", 101 + index) }));
  const pair = { id: "pair", category: "reconvergence", stemId: "s", mergeId: "m", paths };
  const workspace = { document: { name: "paths" }, query: { nodeById: new Map(), edgeById: new Map() } };
  const query = createStructureQuery({ reconvergence: { results: [pair] }, blocks: { results: [] } });
  const detail = { id: pair.id, status: "complete", nodeIds: ids("u", 204), edgeIds: [] };
  const inspect = options => renderAigStructureInspector(workspace, { query, selectedId: pair.id, ...options });
  const nodes = html => [...html.matchAll(/data-aig-select="([^"]+)"/g)].map(match => match[1]);
  const lists = [];
  inspect({ lists });
  inspect({ lists, detailSection: "path-a", detailPages: { "path-a": 1 } });
  inspect({ lists, detailSection: "path-b" });
  inspect({ lists, detailSection: "union", detail });
  assert.deepEqual(lists.map(list => [list.id, list.count, list.page ?? 0]), [
    ["detail-witness", 205, 0], ["detail-path-a", 102, 1], ["detail-path-b", 103, 0], ["detail-union", 204, 0]
  ]);
  assert.match(lists[0].renderRow(101), /A · 101.*a101/);
  assert.match(lists[0].renderRow(102), /B · 0.*b0/);
  assert.equal(lists[0].keyAt(102), lists[2].keyAt(0));
  assert.match(lists[3].renderRow(203), /u203/);
  assert.deepEqual(nodes(inspect({ detailSection: "path-a", detailPage: 1 })), ["a100", "a101"]);
  assert.deepEqual(nodes(inspect({ detailSection: "path-b", detailPage: 1 })), ["b100", "b101", "b102"]);
  assert.deepEqual(nodes(inspect({ detail, detailSection: "union", detailPage: 2 })), ["u200", "u201", "u202", "u203"]);
  const unavailable = inspect({ detail: { ...detail, id: "old" }, detailSection: "union", detailStatus: "error", detailError: "<timeout>" });
  assert.match(unavailable, /&lt;timeout&gt;/);
  assert.match(unavailable, /data-aig-analysis-action="retry-detail"/);
  assert.doesNotMatch(unavailable, /data-aig-analysis-section="union"/);
  assert.deepEqual(nodes(unavailable), ids("a", 100), "failed details keep current witness paths available");
});

test("related blocks and reconvergence use independent bookmarks inside the selected object's witness scope", () => {
  const entries = category => Array.from({ length: 25 }, (_, i) => ({ id: category + i, category, nodeIds: ["a"],
    kind: "xor", rootId: "x", boundaryIds: [], paths: [0, 1].map(() => ({ nodeIds: ["a"], edgeIds: [] })) }));
  const query = createStructureQuery({ blocks: { results: entries("block") }, reconvergence: { results: entries("reconvergence") } });
  const workspace = { document: { name: "related" }, query: { nodeById: new Map() } };
  const inspect = objectRelatedPages => renderAigStructureMembership(workspace, { id: "a" }, { query, objectRelatedPages });
  const links = html => [...html.matchAll(/data-aig-analysis-select="([^"]+)"/g)].map(match => match[1]);
  const first = inspect({}), last = inspect({ block: 1, reconvergence: 1 });
  assert.doesNotMatch(first, /inspection-pager/);
  const lists = [];
  renderAigStructureMembership(workspace, { id: "a" }, { query, lists, objectRelatedPages: { block: 1, reconvergence: 0 } });
  assert.deepEqual(lists.map(list => [list.ref, list.pageSize, list.count, list.page]), [
    ["analysis-related-block", 20, 25, 1], ["analysis-related-reconvergence", 20, 25, 0]
  ]);
  for (const list of lists) {
    assert.equal(list.findKey(list.keyAt(24)), 24);
    assert.match(list.renderRow(24), /data-aig-related/);
  }
  assert.match(first, /two witness paths/);
  assert.equal(links(first).length, 40);
  assert.equal(links(inspect({ block: 1 })).length, 25);
  assert.equal(links(last).length, 10);
  assert.equal(new Set([...links(first), ...links(last)]).size, 50);
});

test("a completed union remaps the current related block by result ID when earlier rows are inserted", () => {
  const paths = [0, 1].map(() => ({ nodeIds: ["s", "m"], edgeIds: ["e"] }));
  const pair = { id: "pair", category: "reconvergence", stemId: "s", mergeId: "m", paths };
  const blocks = ["new", "s", "m"].map(id => ({
    id: "block-" + id, category: "block", nodeIds: [id], boundaryIds: [], kind: "xor", rootId: id
  }));
  const query = createStructureQuery({ reconvergence: { results: [pair] }, blocks: { results: blocks } });
  const workspace = { document: { name: "paths" }, query: { nodeById: new Map(), edgeById: new Map() } };
  const inspect = detail => {
    const lists = [];
    renderAigStructureInspector(workspace, { lists, query, selectedId: pair.id, detail });
    return lists.find(list => list.ref === "analysis-related-block");
  };
  const before = inspect();
  const after = inspect({ id: pair.id, status: "complete", nodeIds: ["s", "new", "m"], edgeIds: ["e"] });
  assert.equal(before.count, 2);
  assert.equal(after.count, 3);
  assert.equal(after.findKey(before.keyAt(1)), 2);
});
