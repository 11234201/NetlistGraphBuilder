import test from "node:test";
import assert from "node:assert/strict";
import { instance } from "../../vendor/graphviz/viz.js";
import { formatBlifSourceName, applyBlifDisplayNames } from "../../src/domains/aig/blif_display_names.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { parseBlifSource } from "../../src/domains/aig/blif_parser.js";
import { adaptAndNotBlif, adaptAbcDot } from "../../src/domains/aig/aig_semantics.js";
import { parseDotSource } from "../../src/domains/aig/dot_parser.js";
import { normalizeAig } from "../../src/domains/aig/aig_normalize.js";
import { freezeAig } from "../../src/domains/aig/aig_diagnostics.js";
import { createAigQuery, buildAigSearchIndex, searchAigIndex } from "../../src/domains/aig/aig_query.js";
import { projectAigDot } from "../../src/domains/aig/aig_projection.js";
import { queryAigView, restoreAigFocus } from "../../src/domains/aig/aig_view_query.js";
import { createAigScene } from "../../src/domains/aig/aig_scene.js";
import { graphvizJsonToGeometry } from "../../src/layout/graphviz_geometry.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { renderAigInspector, renderAigNavigator } from "../../src/ui/aig_panels.js";

const blif = (body, inputs = "a b", outputs = "y") => `.model names\n.inputs ${inputs}\n.outputs ${outputs}\n${body}\n.end\n`;
const imported = (text) => importAigSource(text, { format: "blif", name: "names.blif" });
const sourceNode = (model, name, kind = "and") => model.nodes.find((node) => node.kind === kind &&
  node.sourceRefs.some((ref) => ref.id === name && !ref.alias && !ref.generatedFor));
const identities = (model) => ({
  nodes: model.nodes.map(({ label, ...node }) => node), edges: model.edges, provenance: model.provenance,
  normalizationVersion: model.normalizationVersion
});

test("BLIF numbered PI, AND and PO labels preserve the declared spelling rules", () => {
  const cases = [
    ["n42", "n42"], ["x42", "x42"], ["N42", "N42"], ["node42", "42"], ["ab42", "42"],
    ["node_42", "42"], ["n_42", "42"], ["42", "42"], ["n0042", "n0042"], ["node0042", "0042"],
    ["path/n42", "42"], ["foo2bar03", "03"], ["signal", "signal"], ["bus[42]", "bus[42]"],
    ["雪42", "42"], ["node٠٤٢", "node٠٤٢"], ["0", "0"], ["node" + "0".repeat(5) + "9".repeat(400), "0".repeat(5) + "9".repeat(400)]
  ];
  for (const [name, expected] of cases) {
    assert.equal(formatBlifSourceName(name), expected);
    const gate = imported(blif(`.names a b ${name}\n11 1`, "a b", name));
    for (const kind of ["and", "po"]) {
      const node = sourceNode(gate.model, name, kind);
      assert.equal(node.label, expected, `${kind}: ${name}`);
      assert.equal(node.sourceRefs[0].id, name);
    }
    const port = imported(blif("", name, name));
    assert.equal(sourceNode(port.model, name, "pi").label, expected);
    assert.equal(sourceNode(port.model, name, "po").label, expected);
  }
});

test("display labels are derived after canonical identity and never mutate normalized source data", () => {
  const text = blif(".names a b n10\n11 1\n.names a c node20\n11 1\n.names n10 node20 x40\n11 1", "a b c", "x40");
  const normalized = freezeAig(normalizeAig(adaptAndNotBlif(parseBlifSource(text))));
  const before = JSON.stringify(normalized);
  const displayed = applyBlifDisplayNames(normalized);
  const actual = imported(text).model;
  assert.equal(JSON.stringify(normalized), before);
  assert.deepEqual(identities(displayed), identities(normalized));
  assert.deepEqual(identities(actual), identities(normalized));
  assert.deepEqual(actual.nodes.filter((node) => node.kind === "and").map((node) => node.label), ["n10", "20", "x40"]);
  assert.strictEqual(displayed.edges, normalized.edges);
  assert.strictEqual(displayed.provenance, normalized.provenance);
  assert.ok(Object.isFrozen(actual.nodes));
});

test("folded aliases and inversions cannot replace true PI or AND names", () => {
  const text = blif(".names z10 A0\n0 1\n.names z10 b node0042\n11 0\n.names node0042 A1\n0 1\n.names node0042 B2\n1 1",
    "z10 b", "A0 A1 B2");
  const { model } = imported(text);
  const input = sourceNode(model, "z10", "pi");
  const gate = sourceNode(model, "node0042");
  assert.equal(input.sourceRefs[0].id, "A0", "the inverted alias sorts before its defining input");
  assert.equal(input.label, "z10");
  assert.equal(gate.sourceRefs[0].id, "A1");
  assert.equal(gate.label, "0042");
  assert.deepEqual(gate.sourceRefs.map((ref) => [ref.id, ref.inverted, Boolean(ref.alias)]),
    [["A1", false, true], ["B2", true, true], ["node0042", true, false]]);
  assert.equal(model.nodes.filter((node) => node.kind === "and").length, 1);
  assert.deepEqual(model.nodes.filter((node) => node.kind === "po").map((node) => node.label), ["A0", "A1", "B2"]);
});

test("XOR and XNOR helpers keep explicit generated names while roots follow source names", () => {
  for (const cover of ["01 1\n10 1", "00 1\n11 1"]) {
    const { model } = imported(blif(`.names a b node0042\n${cover}`, "a b", "node0042"));
    assert.equal(sourceNode(model, "node0042").label, "0042");
    const helpers = model.nodes.filter((node) => node.sourceRefs.some((ref) => ref.generatedFor));
    assert.deepEqual(helpers.map((node) => node.label).sort(), ["XOR 0 node0042", "XOR 1 node0042"]);
    assert.ok(helpers.every((node) => node.sourceRefs[0].generatedFor === "node0042"));
  }
});

test("merged constants retain their constant label and every source reference", () => {
  const { model } = imported(blif(".names zero42\n0\n.names one43\n1", "", "zero42 one43"));
  const constant = model.nodes.find((node) => node.kind === "constant");
  assert.equal(constant.id, "n0");
  assert.equal(constant.label, "0");
  assert.deepEqual(constant.sourceRefs.map((ref) => [ref.id, ref.inverted]), [["one43", true], ["zero42", false]]);
  assert.deepEqual(model.nodes.filter(node => node.kind === "po").map(node => [node.id, node.label]),
    [["po0", "42"], ["po1", "43"]]);
  assert.deepEqual(model.edges.map(edge => [edge.source, edge.target, edge.inverted]),
    [["n0", "po0", false], ["n0", "po1", true]]);
  const derived = freezeAig({ nodes: [{ id: "helper", kind: "boundary", label: "In · external", sourceRefs: [] }], edges: [] });
  assert.equal(applyBlifDisplayNames(derived).nodes[0].label, "In · external");
});

test("colliding display labels preserve distinct identity and searchable full source names", () => {
  const data = imported(blif(".names a b first42\n11 1\n.names a b second42\n01 1", "a b", "first42 second42"));
  const first = sourceNode(data.model, "first42"), second = sourceNode(data.model, "second42");
  assert.equal(first.label, "42");
  assert.equal(second.label, "42");
  assert.notEqual(first.id, second.id);
  const index = buildAigSearchIndex(data.model);
  for (const name of ["first42", "second42"]) {
    const hit = searchAigIndex(index, name).find((entry) => entry.kind === "and");
    assert.equal(hit.id, sourceNode(data.model, name).id);
    assert.match(hit.detail, new RegExp(name));
    const browsed = searchAigIndex(index, "").find((entry) => entry.id === hit.id);
    assert.equal(browsed.label, "42");
    assert.match(browsed.detail, new RegExp(name));
  }
  assert.deepEqual(new Set(searchAigIndex(index, "42").filter((entry) => entry.kind === "and").map((entry) => entry.id)),
    new Set([first.id, second.id]));
});

test("colliding canvas and connection titles expose escaped true source names while keeping basic labels", async () => {
  const firstName = 'first<&"42', secondName = 'second<&"42', mappedName = 'mapped<&"gate';
  const text = `# ${firstName} ${mappedName}\n` + blif([
    `.names a b ${firstName}\n11 1`, `.names a b ${secondName}\n01 1`,
    `.names ${firstName} A0\n0 1`, `.names ${firstName} ${secondName} y\n11 1`
  ].join("\n"), "a b", "y A0");
  const data = imported(text), query = createAigQuery(data.model, data.analysis);
  const first = sourceNode(data.model, firstName), second = sourceNode(data.model, secondName);
  const consumer = sourceNode(data.model, "y");
  assert.equal(first.sourceRefs[0].id, "A0", "the earlier alias cannot become the source title");
  for (const [node, name] of [[first, firstName], [second, secondName]]) {
    assert.equal(node.label, "42");
    assert.ok(query.objectTitle(node.id).includes(`Source: ${name}`));
    assert.ok(!query.objectTitle(node.id).includes("Source: A0"));
  }
  assert.ok(query.objectTitle(first.id).includes(`${firstName}: ${mappedName}`));
  const html = renderAigInspector({ document: data, query }, { selectedId: consumer.id, tab: "connections" });
  for (const [node, escaped] of [[first, "first&lt;&amp;&quot;42"], [second, "second&lt;&amp;&quot;42"]]) {
    const button = html.match(new RegExp(`data-aig-select="${node.id}" title="([^"]*)"`));
    assert.ok(button, node.id);
    assert.ok(button[1].includes(`Source: ${escaped}`));
  }
  assert.ok(html.includes('mapped&lt;&amp;&quot;gate'));
  assert.ok(html.includes('>42</button>'), "source details do not replace the visible basic label");
  assert.ok(!html.includes(firstName));
  const viz = await instance();
  for (const viewStyle of ["abc", "standard"]) {
    const json = JSON.parse(viz.renderString(projectAigDot(data.model, { viewStyle }), { format: "json" }));
    const geometry = graphvizJsonToGeometry(json, { nodeLabels: new Map(data.model.nodes.map(node => [node.id, node.label])) });
    const svg = renderSvgScene(createAigScene(data.model, data.analysis, geometry, { viewStyle }));
    for (const escaped of ['first&lt;&amp;"42', 'second&lt;&amp;"42']) assert.ok(svg.includes(`Source: ${escaped}`));
    assert.match(svg, />42<\/text>/);
    assert.ok(!svg.includes(firstName));
    assert.ok(svg.includes('mapped&lt;&amp;"gate'));
  }
});

test("shared source titles retain generated-node context and bound mapping details", () => {
  const data = imported(blif(".names a b node42\n01 1\n10 1", "a b", "node42"));
  const query = createAigQuery(data.model, data.analysis);
  const helper = data.model.nodes.find(node => node.sourceRefs.some(ref => ref.generatedFor));
  assert.ok(query.objectTitle(helper.id).startsWith(helper.label + "\n"));
  assert.match(query.objectTitle(helper.id), /Generated for \.names node42/);
  assert.doesNotMatch(query.objectTitle(helper.id), /Source: node42/);
  const consumer = sourceNode(data.model, "node42");
  const html = renderAigInspector({ document: data, query }, { selectedId: consumer.id, tab: "connections" });
  assert.match(html, /Generated for \.names node42/);
  const enriched = { ...consumer, nameMappings: Array.from({ length: 10 }, (_, index) => ({ signalId: "node42", name: `mapped${index}`, inverted: index === 0 })) };
  const detailed = createAigQuery({ ...data.model, nodes: data.model.nodes.map(node => node === consumer ? enriched : node) }, data.analysis);
  assert.match(detailed.objectTitle(consumer.id), /mapped0 \(inverted\)/);
  assert.match(detailed.objectTitle(consumer.id), /mapped7/);
  assert.doesNotMatch(detailed.objectTitle(consumer.id), /mapped8|mapped9/);
});

test("mapping comments remain searchable context without replacing default object labels", () => {
  const text = "# node42 top/gate\n# A0 inverted/alias\n" + blif(".names a b node42\n11 1\n.names node42 A0\n0 1", "a b", "A0");
  const data = imported(text);
  const gate = sourceNode(data.model, "node42");
  assert.equal(gate.label, "42");
  const index = buildAigSearchIndex(data.model);
  const entry = searchAigIndex(index, "").find((node) => node.id === gate.id);
  assert.equal(entry.label, "42");
  assert.match(entry.detail, /top\/gate.*node42/);
  for (const term of ["node42", "top/gate", "A0", "inverted/alias"]) {
    const hit = searchAigIndex(index, term).find((node) => node.id === gate.id);
    assert.ok(hit, term);
    if (term === "A0" || term === "inverted/alias") assert.match(hit.detail, /inverted/);
  }
  const query = createAigQuery(data.model, data.analysis);
  const workspace = { document: data, query, search: (text, limit) => searchAigIndex(index, text, limit) };
  const objects = renderAigNavigator(workspace, { tab: "objects", type: "and" });
  assert.match(objects, /<span>42<\/span>/);
  assert.match(objects, /top\/gate/);
  const selected = renderAigInspector(workspace, { selectedId: gate.id, tab: "source" });
  assert.match(selected, /<strong title="42">42<\/strong>/);
  assert.match(selected, /node42/);
  const output = sourceNode(data.model, "A0", "po");
  const connections = renderAigInspector(workspace, { selectedId: output.id, tab: "connections" });
  assert.match(connections, /42 · top\/gate/);
});

test("declaration and node-array permutations preserve display labels and both DOT projections", () => {
  const tables = [".names a b node0042\n11 1", ".names a c x99\n11 1", ".names node0042 x99 path/n8\n11 1"];
  const first = imported(blif(tables.join("\n"), "a b c", "path/n8"));
  const permuted = imported(blif([...tables].reverse().join("\n"), "c b a", "path/n8"));
  const labels = (model) => model.nodes.map(({ id, kind, label }) => ({ id, kind, label }));
  assert.deepEqual(labels(first.model), labels(permuted.model));
  const reversed = applyBlifDisplayNames({ ...first.model, nodes: [...first.model.nodes].reverse(), edges: [...first.model.edges].reverse() });
  for (const viewStyle of ["abc", "standard"]) {
    assert.equal(projectAigDot(first.model, { viewStyle }), projectAigDot(permuted.model, { viewStyle }));
    assert.equal(projectAigDot(first.model, { viewStyle }), projectAigDot(reversed, { viewStyle }));
  }
  const root = sourceNode(first.model, "node0042");
  const restored = restoreAigFocus({ documentId: "saved", model: first }, "whole", { focusedRootNodeIds: [root.id] });
  assert.equal(restored.focusedRootRefs[0].localId, root.id);
});

test("Whole and Focused use the same source labels through real Graphviz and SVG export", async () => {
  const data = imported(blif(".names a b node0042\n11 1\n.names node0042 b x99\n11 1", "a b", "x99"));
  const gate = sourceNode(data.model, "node0042");
  const focused = queryAigView({ model: data }, { mode: "focused", rootNodeIds: [gate.id], faninDepth: 1, fanoutDepth: 1 });
  assert.equal(focused.model.nodes.find((node) => node.id === gate.id).label, "0042");
  const viz = await instance();
  for (const view of [data, focused]) for (const viewStyle of ["abc", "standard"]) {
    const dot = projectAigDot(view.model, { viewStyle });
    assert.ok(dot.includes(`"${gate.id}" [id="${gate.id}", label="0042", shape=ellipse]`));
    const json = JSON.parse(viz.renderString(dot, { format: "json" }));
    const geometry = graphvizJsonToGeometry(json, { nodeLabels: new Map(view.model.nodes.map((node) => [node.id, node.label])) });
    const svg = renderSvgScene(createAigScene(view.model, view.analysis, geometry, { viewStyle }));
    assert.match(svg, />0042<\/text>/);
    assert.ok(svg.includes(`aria-label="and: node0042 · ${gate.id}"`));
  }
});

test("ABC DOT labels and normalization remain unchanged", () => {
  const text = 'digraph { edge[dir=back]; p[shape=triangle,label="node0042"]; q[shape=triangle,label="x43"]; g[shape=ellipse,label="node999"]; o[shape=invtriangle,label="output123"]; g->p; g->q; o->g; }';
  const normalized = normalizeAig(adaptAbcDot(parseDotSource(text)));
  const data = importAigSource(text, { format: "abc-dot" });
  assert.deepEqual(data.model, normalized);
  assert.equal(data.model.nodes.find((node) => node.kind === "and").label, "3");
  assert.ok(data.model.nodes.some((node) => node.kind === "pi" && node.label === "node0042"));
  assert.equal(data.model.nodes.find((node) => node.kind === "po").label, "output123");
  for (const viewStyle of ["abc", "standard"]) assert.equal(projectAigDot(data.model, { viewStyle }), projectAigDot(normalized, { viewStyle }));
});
