import test from "node:test";
import assert from "node:assert/strict";
import { renderAigNavigator, renderAigInspector, revealAigNavigatorSelection, AIG_PANEL_PAGE_SIZE } from "../../src/ui/aig_panels.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigQuery } from "../../src/domains/aig/aig_query.js";
import { analyzeAigStructure } from "../../src/domains/aig/structure_analysis.js";
import { createStructureQuery } from "../../src/domains/aig/structure_query.js";

function createWorkspace(extraNodes = 0) {
  const nodes = [
    { id: "pi:0", kind: "pi", label: 'input<&"雪', level: 0, sourceRefs: [{ id: 'source"<pi>', label: 'input<&"雪', line: 2, column: 3, inverted: false }] },
    { id: "and:0", kind: "and", label: "1", level: 1, sourceRefs: [{ id: "n1", label: "shared", line: 4, inverted: false }, { id: "n2", label: "negative", line: 5, inverted: true }] },
    { id: "po:0", kind: "po", label: "output", level: 1, sourceRefs: [] },
    ...Array.from({ length: extraNodes }, (_, index) => ({ id: `extra:${index}`, kind: "po", label: `output_${String(index).padStart(4, "0")}`, level: 1, sourceRefs: [] }))
  ];
  const edges = [
    { id: "edge:0", source: "pi:0", target: "and:0", slot: 0, inverted: false, sourceRefs: [] },
    { id: "edge:1", source: "pi:0", target: "and:0", slot: 1, inverted: true, sourceRefs: [] },
    { id: "edge:2", source: "and:0", target: "po:0", slot: 0, inverted: false, sourceRefs: [] },
    ...Array.from({ length: extraNodes }, (_, index) => ({ id: `fanout:${index}`, source: "and:0", target: `extra:${index}`, slot: 0, inverted: false, sourceRefs: [] }))
  ];
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const edgeById = new Map(edges.map((edge) => [edge.id, edge]));
  const incoming = {}, outgoing = {}, fanout = {};
  for (const node of nodes) { incoming[node.id] = []; outgoing[node.id] = []; fanout[node.id] = 0; }
  for (const edge of edges) { incoming[edge.target].push(edge.id); outgoing[edge.source].push(edge.id); fanout[edge.source] += 1; }
  const analysis = { depth: 1, counts: { pi: 1, and: 1, po: extraNodes + 1, constant: 0, edges: edges.length, invertedEdges: 1 }, fanout, incoming, outgoing,
    criticalNodes: ["pi:0", "and:0", "po:0"], criticalEdges: ["edge:0", "edge:2"] };
  let searches = 0;
  return {
    document: { model: { nodes, edges }, analysis, format: "blif", name: 'test<".blif', source: "source text" },
    query: { nodeById, edgeById, criticalNodes: new Set(analysis.criticalNodes), criticalEdges: new Set(analysis.criticalEdges), getObject(id) { return nodeById.get(id) || edgeById.get(id); } },
    search(text, limit) { searches += 1; return nodes.filter((node) => `${node.label} ${node.sourceRefs.map((ref) => ref.id).join(" ")}`.includes(text)).slice(0, limit); },
    get searches() { return searches; }
  };
}

test("AIG navigator escapes source names and defaults to bounded PI/PO browsing", () => {
  const workspace = createWorkspace(130);
  const design = renderAigNavigator(workspace);
  assert.match(design, /test&lt;&quot;\.blif/);
  assert.match(design, /Maximum AND depth/);
  assert.match(design, /Fanout ≥ 2/);
  const objects = renderAigNavigator(workspace, { tab: "objects" });
  assert.equal((objects.match(/data-aig-select=/g) || []).length, AIG_PANEL_PAGE_SIZE);
  assert.match(objects, /input&lt;&amp;&quot;雪/);
  assert.doesNotMatch(objects, /data-aig-select="and:0"/);
  assert.match(objects, /132 objects/);
  assert.doesNotMatch(objects, /data-aig-page/);
  const pathNav = renderAigNavigator(workspace, { tab: "path" });
  assert.match(pathNav, /data-aig-nav-tab="path"[^>]*aria-selected="true"/);
  assert.doesNotMatch(pathNav, /data-aig-nav-content=/);
  const next = renderAigNavigator(workspace, { tab: "objects", page: 1 });
  assert.equal((next.match(/data-aig-select=/g) || []).length, 32);
  assert.equal(workspace.searches, 1, "pagination reuses the query result");
});

test("AIG navigator filters with analysis indexes and retains an excluded selection", () => {
  const workspace = createWorkspace();
  const options = { tab: "objects", type: "all", analysisFilter: "fanout", fanoutThreshold: 2, sort: "fanout" };
  const first = renderAigNavigator(workspace, options);
  assert.match(first, /data-aig-select="pi:0"/);
  assert.doesNotMatch(first, /data-aig-select="and:0"/);
  const selected = renderAigNavigator(workspace, { ...options, selectedId: "and:0" });
  assert.match(selected, /Current selection is outside the filter/);
  assert.match(selected, /data-aig-show-selection="and:0"/);
  assert.equal(workspace.searches, 1, "selection does not rerun search/filter/sort");
  const source = renderAigNavigator(workspace, { tab: "objects", type: "all", query: "n2" });
  assert.match(source, /data-aig-select="and:0"/);
});

test("AIG object and edge panels use topology levels for designs with input offsets", () => {
  const imported = importAigSource(".model gates\n.inputs a b\n.outputs y\n.names a b y\n11 1\n.end", {
    name:"gates.blif", levelFile:{name:"gates.level", text:"a 3"}
  });
  const query = createAigQuery(imported.model, imported.analysis);
  const workspace = {document:imported, query, search:() => imported.model.nodes};
  const objects = renderAigNavigator(workspace, {tab:"objects", sort:"depth"});
  assert.match(objects, /topology level 3 · fanout/);
  assert.match(objects, /Topology level \(highest first\)/);
  const input = imported.model.nodes.find(node => node.kind === "pi" && node.label === "a");
  const edge = imported.model.edges.find(candidate => candidate.source === input.id);
  const analysis = renderAigInspector(workspace, {selectedId:edge.id, tab:"analysis"});
  assert.match(analysis, /Source topology level<\/dt><dd><code>3/);
  assert.match(analysis, /Target topology level<\/dt><dd><code>4/);
});

test("AIG navigator provides the full object reader and an offscreen selection without stepping the camera", () => {
  const workspace = createWorkspace(230);
  const options = { tab: "objects", type: "po", query: "output_", sort: "name", page: 0, selectedId: "extra:229" };
  const lists = [];
  const html = renderAigNavigator(workspace, { ...options, lists });
  assert.doesNotMatch(html, /data-aig-page|data-aig-select=/);
  const [view] = lists;
  assert.equal(view.count, 230);
  assert.equal(view.page, 0);
  assert.equal(view.selectedIndex, 229);
  assert.equal(view.revealLabel, "Show selection");
  assert.equal(view.maxNumber, 231);
  assert.equal(view.findNumber(1), -1);
  assert.match(view.renderRow(229), /data-aig-select="extra:229"[^>]*aria-current="true"/);
  const searches = workspace.searches;
  for (let i = 0; i < view.count; i++) {
    assert.equal(view.keyAt(i), "extra:" + i);
    assert.equal(view.rowNumber(i), i + 2);
    assert.equal(view.findNumber(i + 2), i);
    assert.match(view.renderRow(i), new RegExp(`data-aig-select="extra:${i}"`));
  }
  assert.equal(workspace.searches, searches);
  renderAigNavigator(workspace, { tab: "objects", type: "pi", query: "input" });
  assert.equal(view.keyAt(0), "extra:0", "a newer projection cannot retarget mounted rows");
});

test("revealing an off-page selection preserves filters and sort and reuses cached positions", () => {
  const workspace = createWorkspace(230);
  const options = Object.freeze({ tab: "objects", type: "po", query: "output_", analysisFilter: "all", sort: "fanout", page: 0 });
  renderAigNavigator(workspace, { ...options, selectedId: "extra:229" });
  const revealed = revealAigNavigatorSelection(workspace, options, "extra:229");
  assert.deepEqual(revealed, { ...options, page: 2 });
  const html = renderAigNavigator(workspace, { ...revealed, selectedId: "extra:229" });
  assert.match(html, /data-aig-select="extra:229"[^>]*aria-current="true"/);
  assert.doesNotMatch(html, /data-aig-show-selection/);
  assert.equal(workspace.searches, 2, "one base index and one text search, no scan on reveal");
});

test("revealing a filtered-out selection clears excluding filters and opens its actual page", () => {
  const workspace = createWorkspace(230);
  const options = Object.freeze({ tab: "objects", type: "pi", query: "input", analysisFilter: "fanout", sort: "name", page: 0 });
  const filtered = renderAigNavigator(workspace, { ...options, selectedId: "extra:229" });
  assert.match(filtered, /Current selection is outside the filter/);
  const revealed = revealAigNavigatorSelection(workspace, options, "extra:229");
  assert.deepEqual(revealed, { ...options, type: "all", query: "", analysisFilter: "all", page: 2 });
  const html = renderAigNavigator(workspace, { ...revealed, selectedId: "extra:229" });
  assert.match(html, /data-aig-select="extra:229"[^>]*aria-current="true"/);
  assert.doesNotMatch(html, /data-aig-show-selection/);
  assert.equal(workspace.searches, 3, "only clearing the filters builds a new result index");
});

test("AIG reveal only relaxes filters excluding the selected node", () => {
  const workspace = createWorkspace(230);
  const options = { tab: "objects", type: "po", query: "no match", analysisFilter: "all", sort: "name" };
  assert.deepEqual(revealAigNavigatorSelection(workspace, options, "extra:229"), { ...options, query: "", page: 2 });
  assert.deepEqual(revealAigNavigatorSelection(workspace, { ...options, type: "pi", query: "output_" }, "extra:229"),
    { ...options, type: "all", query: "output_", page: 2 });
});

test("revealing selection uses the active fanout threshold without storing it in panel filters", () => {
  const workspace = createWorkspace();
  const options = { tab: "objects", type: "all", query: "", analysisFilter: "fanout", sort: "name", page: 0 };
  const html = renderAigNavigator(workspace, { ...options, selectedId: "pi:0", fanoutThreshold: 3 });
  assert.match(html, /Current selection is outside the filter/);
  assert.deepEqual(revealAigNavigatorSelection(workspace, options, "pi:0", 3), { ...options, analysisFilter: "all" });
});

test("AIG inspector preserves each duplicate slot and independent polarity/critical state", () => {
  const workspace = createWorkspace();
  const html = renderAigInspector(workspace, { selectedId: "and:0" });
  assert.match(html, /data-aig-select="edge:0">Slot 0/);
  assert.match(html, /data-aig-select="edge:1">Slot 1/);
  assert.match(html, /Slot 1<\/button>\s+<span>Inverted<\/span><\/div>/);
  assert.match(html, /Slot 0<\/button>\s+<span>Positive<\/span><strong>Critical/);
  assert.match(html, /data-aig-select="edge:2"/);
  const edge = renderAigInspector(workspace, { selectedId: "edge:1" });
  assert.match(edge, /data-aig-inspected-id="edge:1"/);
  assert.match(edge, /Inverted \(dashed\)/);
  assert.match(edge, /Logical critical path<\/dt><dd><code>No/);
  assert.match(edge, /data-aig-select="pi:0"/);
  assert.match(edge, /data-aig-select="and:0"/);
});

test("AIG directional readers preserve edge identity, polarity, and the original combined archive offsets", () => {
  const workspace = createWorkspace(220);
  workspace.visibleEdgeIds = new Set(["edge:0"]);
  const lists = [];
  for (const connectionDirection of ["all", "fanin", "fanout"]) {
    const markup = renderAigInspector(workspace, { lists, selectedId: "and:0", connectionDirection, page: 1 });
    assert.doesNotMatch(markup, /data-aig-page|<tr>/);
    assert.match(markup, new RegExp(`data-aig-connection-direction="${connectionDirection}" aria-pressed="true"`));
  }
  const [all, incoming, outgoing] = lists;
  assert.deepEqual(lists.map(({ count, page, archiveOffset }) => [count, page, archiveOffset]),
    [[223, 1, 0], [2, 0, 0], [221, 0, 2]]);
  const keys = view => Array.from({ length: view.count }, (_, i) => view.keyAt(i));
  assert.deepEqual(keys(all), [...keys(incoming), ...keys(outgoing)]);
  assert.equal(new Set(keys(all)).size, 223);
  assert.match(incoming.textAt(1), /slot 1 inverted/);
  assert.match(incoming.renderRow(1), /outside Focused/);
  assert.match(outgoing.textAt(220), /output_0219/);
  assert.match(outgoing.renderRow(220), /data-aig-select="fanout:219"/);
});

test("the legacy Source page restores just one applicable group and retains every short-group record", () => {
  for (const [sources, mappings] of [[205, 2], [2, 205], [205, 205]]) {
    const workspace = createWorkspace();
    const object = workspace.query.getObject("and:0");
    object.sourceRefs = Array.from({ length: sources }, (_, i) => ({ id: "ref-" + i, label: "same", line: i + 1 }));
    object.nameMappings = Array.from({ length: mappings }, (_, i) => ({ signalId: "n1", name: "alias-" + i, line: i + 1 }));
    const lists = [];
    renderAigInspector(workspace, { selectedId: object.id, tab: "source", page: 2, lists });
    const [refs, names] = lists;
    assert.deepEqual(lists.map(group => group.page), sources > 200 ? [2, 0] : [0, 2]);
    assert.equal(refs.count, sources);
    assert.equal(names.count, mappings);
    assert.notEqual(refs.keyAt(0), refs.keyAt(1));
    assert.notEqual(names.keyAt(0), names.keyAt(1));
    assert.match(refs.renderRow(1), /data-aig-copy="ref-1"/);
    assert.match(names.renderRow(1), /data-aig-copy="alias-1"/);
  }
});

test("AIG inspector renders bounded connections, full source aliases, analysis and missing selection", () => {
  const workspace = createWorkspace(220);
  const first = renderAigInspector(workspace, { selectedId: "and:0" });
  assert.equal((first.match(/<tr>/g) || []).length, AIG_PANEL_PAGE_SIZE + 1);
  const last = renderAigInspector(workspace, { selectedId: "and:0", page: 2 });
  assert.equal((last.match(/<tr>/g) || []).length, 24);
  const source = renderAigInspector(workspace, { selectedId: "and:0", tab: "source" });
  assert.match(source, /shared/);
  assert.match(source, /negative/);
  assert.match(source, /line 5/);
  assert.match(source, /Alias polarity<\/dt><dd><code>Inverted/);
  const escaped = renderAigInspector(workspace, { selectedId: "pi:0", tab: "source" });
  assert.match(escaped, /data-aig-copy="input&lt;&amp;&quot;雪"/);
  assert.doesNotMatch(escaped, /<pi>/);
  const analysis = renderAigInspector(workspace, { selectedId: "and:0", tab: "analysis", fanoutThreshold: 222 });
  assert.doesNotMatch(analysis, /not cell timing|PO reference/);
  assert.match(analysis, /Fanout references<\/dt><dd><code>221/);
  assert.match(analysis, /Threshold reached<\/dt><dd><code>No/);
  const empty = renderAigInspector(workspace, { selectedId: "missing" });
  assert.match(empty, /Select an object/);
  assert.doesNotMatch(empty, /data-aig-inspected-id/);
});

test("AIG edge source details distinguish original literal polarity from alias-normalized polarity", () => {
  const imported = importAigSource(`.model alias_polarity
.inputs a c
.outputs y
.names a b
0 1
.names b c y
01 1
.end`, { format: "blif", name: "alias.blif" });
  const { model, analysis } = imported;
  const workspace = { document: imported, query: createAigQuery(model, analysis) };
  const edge = model.edges.find((candidate) => candidate.sourceRefs.some((ref) => ref.id === "b"));
  assert.equal(edge.inverted, false, "inverting the inverted alias b produces a positive normalized edge");
  const source = renderAigInspector(workspace, { selectedId: edge.id, tab: "source" });
  assert.match(source, /Source ID<\/dt><dd><code>b/);
  assert.match(source, /Target source ID<\/dt><dd><code>y/);
  assert.match(source, /Source input slot<\/dt><dd><code>0/);
  assert.match(source, /Source edge polarity<\/dt><dd><code>Inverted/);
  assert.match(source, /Normalized edge polarity<\/dt><dd><code>Positive/);
  assert.doesNotMatch(source, /Alias polarity/);
  const nodeSource = renderAigInspector(workspace, { selectedId: edge.source, tab: "source" });
  assert.match(nodeSource, /Alias polarity<\/dt><dd><code>Inverted/);
  assert.doesNotMatch(nodeSource, /Source edge polarity/);
});

test("BLIF Names exposes the full ordered mapping index, filters, escapes design names and retains outside-Focused mappings", () => {
  const signals = Array.from({ length: 120 }, (_, index) => `n${index}`);
  const comments = signals.map((id) => `# ${id} top/cell[${id}]<&"`);
  const imported = importAigSource(comments.concat([".model mapped", ".inputs " + signals.join(" "),
    ".outputs n0", ".end"]).join("\n"), { format: "blif" });
  const { model, analysis } = imported;
  const workspace = { document: imported, query: createAigQuery(model, analysis), visibleNodeIds: new Set() };
  const options = { tab: "names" };
  const first = renderAigNavigator(workspace, options);
  assert.equal((first.match(/data-aig-select=/g) || []).length, AIG_PANEL_PAGE_SIZE);
  assert.doesNotMatch(first, /data-aig-page/);
  assert.match(first, /121 mappings/);
  assert.match(first, /outside Focused/);
  const last = renderAigNavigator(workspace, { ...options, page: 1 });
  assert.equal((last.match(/data-aig-select=/g) || []).length, 21);
  const filtered = renderAigNavigator(workspace, { ...options, nameQuery: "CELL[N0]" });
  const lists = [];
  renderAigNavigator(workspace, { ...options, nameQuery: "TOP CELL[N119]", lists });
  const [matches] = lists;
  assert.equal(matches.count, 1);
  assert.equal(matches.maxNumber, 121);
  const original = model.nameMappings.findIndex(row => row.signalId === "n119") + 1;
  assert.equal(matches.rowNumber(0), original);
  assert.equal(matches.findNumber(original), 0);
  assert.equal(matches.findNumber(1), -1);
  assert.match(filtered, /2 mappings/);
  assert.match(filtered, /data-aig-copy="top\/cell\[n0\]&lt;&amp;&quot;"/);
  assert.match(filtered, /Output port/);
  const driver = model.nameMappings.find((row) => row.signalId === "n0" && row.usage === "driver");
  const details = renderAigInspector(workspace, { selectedId: driver.nodeId, tab: "source" });
  assert.match(details, /Mapped names/);
  assert.match(details, /n0 → top\/cell\[n0\]&lt;&amp;&quot;/);
});

test("Inspector distinguishes the defining signal from an earlier inverse alias in the mapping summary", () => {
  const document = importAigSource(["# a first_alias", "# z primary_input", ".model names",
    ".inputs z", ".outputs a", ".names z a", "0 1", ".end"].join("\n"), { format: "blif" });
  const query = createAigQuery(document.model, document.analysis);
  const pi = document.model.nodes.find((node) => node.kind === "pi");
  const html = renderAigInspector({ document, query }, { selectedId: pi.id, tab: "source" });
  assert.match(html, /Mapped name<\/dt><dd><code>primary_input/);
  assert.match(html, /BLIF signal<\/dt><dd><code>z/);
  assert.match(html, /Mapping polarity<\/dt><dd><code>Positive/);
  assert.match(html, /a → first_alias.*?Inverted/);
});

test("block formulas and input mappings distinguish different PI signals with the same BLIF design name", () => {
  const document = importAigSource(["# p shared", "# q shared", ".model names", ".inputs p q", ".outputs y",
    ".names p q y", "01 1", "10 1", ".end"].join("\n"), { format: "blif" });
  const result = analyzeAigStructure(document.model);
  const block = result.blocks.results[0];
  const workspace = { document, query: createAigQuery(document.model, document.analysis) };
  const html = renderAigInspector(workspace, { structure: { query: createStructureQuery(result), selectedId: block.id } });
  const [first, second] = block.inputIds;
  assert.ok(html.includes(`${block.rootId} = ${first} ⊕ ${second}`));
  for (const id of block.inputIds) assert.ok(html.includes(`${id} · shared`));
});
