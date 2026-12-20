import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigScene } from "../../src/domains/aig/aig_scene.js";
import { analyzeAigStructure } from "../../src/domains/aig/structure_analysis.js";
import { createStructurePresentation } from "../../src/domains/aig/structure_presentation.js";
import { createStructureQuery } from "../../src/domains/aig/structure_query.js";
import { renderAigStructureInspector } from "../../src/ui/aig_structure_panels.js";
import { renderSvgScene, serializeSvgPrimitive } from "../../src/render/svg_scene_renderer.js";

const position = (id, x, y, width = 20, height = 20) => ({ id, x, y, width, height });
function selection(roots = []) {
  const pair = { id: "pair", category: "reconvergence", stemId: "s", mergeId: "m",
    paths: ["a", "b"].map(branch => ({ nodeIds: ["s", branch, "m"], edgeIds: [branch + "1", branch + "2"], andDepth: 2 })) };
  const results = roots.map(rootId => ({ id: "block:" + rootId, rootId, category: "block", kind: "xor", nodeIds: [rootId], boundaryIds: [] }));
  return { selectedId: pair.id, data: { blocks: { results }, reconvergence: { results: [pair] } } };
}
function label(presentation, node) {
  const text = presentation.nodeOverlay(node).find(part => part.attributes.class === "aig-analysis-role-label");
  assert.ok(text, "a safe endpoint slot should produce a label");
  assert.equal(text.attributes["pointer-events"], "none");
  return text;
}

test("hidden block labels wait for a reveal while a selected pair still locates its endpoints", () => {
  const stem = position("s", 55, 60, 28), merge = position("m", 188, 60, 28);
  let scans = 0;
  const geometry = { bounds: { width: 340, height: 220 },
    get nodes() { scans++; return [stem, merge, position("root", 100, 82, 28)]; } };
  const pair = selection(["root"]);
  const view = { data: pair.data }, hidden = { structureLabels: false };
  const empty = createStructurePresentation(geometry, view, hidden);
  assert.equal(empty.labels.size, 0);
  assert.equal(createStructurePresentation(geometry, view, hidden).labels, empty.labels);
  assert.equal(scans, 0);
  const shown = createStructurePresentation(geometry, view);
  assert.equal(shown.labels.size, 1);
  assert.equal(empty.labels.size, 0, "the original presentation remains unchanged after reveal");
  assert.equal(createStructurePresentation(geometry, view, hidden).labels, shown.labels);
  assert.equal(scans, 1);
  const selected = createStructurePresentation(geometry, selection(["root"]), hidden);
  assert.ok(label(selected, stem));
  assert.ok(label(selected, merge));
  assert.equal(scans, 2);
});

test("browsing AIG blocks and roots defers the independent index of pair witnesses", () => {
  const { data } = selection(["s", "m"]);
  const paths = data.reconvergence.results[0].paths;
  let reads = 0;
  const pair = id => ({ id, category: "reconvergence", get paths() { reads++; return paths; } });
  const first = pair("pair1"), second = pair("pair2");
  data.reconvergence.results = [second, first];
  const query = createStructureQuery(data);
  assert.equal(query.get(first.id), first);
  assert.equal(query.uniqueRoots, 2);
  assert.deepEqual(query.relatedTo(first, "block", { nodeIds: ["s", "m"] }).map(block => block.rootId), ["m", "s"]);
  assert.equal(reads, 0);
  assert.deepEqual(query.related(["s", "a", "m"], "reconvergence"), [first, second]);
  assert.equal(reads, 2);
  assert.deepEqual(query.relatedTo(first, "reconvergence", { nodeIds: ["b"] }), [second]);
  assert.deepEqual(query.related(["s"], "unknown"), []);
  assert.equal(reads, 2, "duplicate memberships and repeated selections reuse the same index");
});

test("endpoint text avoids actual nodes and visible block labels without moving the graph or reserving stale slots", () => {
  const stem = position("s", 55, 60, 28), merge = position("m", 188, 60, 28);
  const geometry = { bounds: { width: 340, height: 220 },
    nodes: [stem, merge, position("root", 100, 82, 28), position("neighbor", 246, 60), position("second", 128, 82)] };
  const original = structuredClone(geometry);
  const view = selection(["root", "second"]);
  const shown = createStructurePresentation(geometry, view);
  assert.equal(shown.labels.size, 2);
  assert.ok(label(shown, stem).attributes.x < stem.x, "the block above root occupies the right slot");
  assert.ok(label(shown, merge).attributes.x < merge.x, "the neighbor blocks the merge's right slot");
  const hidden = createStructurePresentation(geometry, view, { structureLabels: false });
  assert.equal(hidden.labels, shown.labels, "toggling visibility reuses block primitives");
  assert.ok(label(hidden, stem).attributes.x > stem.x + stem.width);
  assert.deepEqual(label(hidden, merge), label(shown, merge));
  const clear = createStructurePresentation(geometry, { data: view.data });
  assert.deepEqual(clear.nodeOverlay(stem), []);
  const reversed = createStructurePresentation({ ...geometry, nodes: [...geometry.nodes].reverse() }, selection(["second", "root"]));
  assert.deepEqual(shown.labels, reversed.labels);
  for (const node of [stem, merge]) {
    assert.deepEqual(label(shown, node), label(reversed, node));
    assert.deepEqual(label(shown, node), label(createStructurePresentation(geometry, view), node));
  }
  assert.deepEqual(geometry, original);
});

test("two endpoints sharing one preferred slot use the alternative pair and reuse a lazily built index", () => {
  const stem = position("s", 44, 20), merge = position("m", 130, 20);
  let scans = 0;
  const geometry = { bounds: { width: 160, height: 60 }, get nodes() { scans++; return [stem, merge]; } };
  const view = selection();
  const empty = createStructurePresentation(geometry, { data: view.data });
  assert.equal(scans, 0, "a result list with no blocks or selection needs no spatial index");
  const selected = createStructurePresentation(geometry, view);
  assert.equal(selected.labels, empty.labels);
  assert.ok(label(selected, stem).attributes.x < stem.x);
  assert.ok(label(selected, merge).attributes.x > stem.x + stem.width);
  const settled = createStructurePresentation(geometry, { ...view, detail: { id: view.selectedId, nodeIds: ["s", "m"], edgeIds: [] } });
  assert.deepEqual(label(selected, merge), label(settled, merge));
  assert.equal(scans, 1, "settling details does not rebuild the geometry index");
});

test("when every slot is obstructed the two halos, edge roles and inspector details remain available", () => {
  const nodes = [position("s", 1, 4, 28, 28), position("m", 70, 4, 28, 28)];
  const view = selection();
  const scene = createStructurePresentation({ bounds: { width: 100, height: 40 }, nodes }, view);
  assert.deepEqual([...scene.edgeRoles.values()], ["a", "a", "b", "b"]);
  for (const node of nodes) {
    assert.equal(scene.nodeRoles.get(node.id), node.id === "s" ? "stem" : "merge");
    const parts = scene.nodeOverlay(node);
    assert.deepEqual(parts.map(item => item.attributes.class), ["aig-analysis-halo"]);
    assert.equal(parts[0].attributes["pointer-events"], "none");
  }
  const workspace = { document: { name: "tight" }, query: { nodeById: new Map(), edgeById: new Map() } };
  const details = renderAigStructureInspector(workspace, { ...view, query: createStructureQuery(view.data) });
  assert.match(details, /<dt>Stem<\/dt><dd><code>s<\/code>/);
  assert.match(details, /<dt>Merge<\/dt><dd><code>m<\/code>/);
});

test("standalone AIG SVG uses the live label coordinates, inverted witness dashes and original hit paths", () => {
  const { model, analysis } = importAigSource(readFileSync(new URL("../fixtures/aig/structure_analysis.blif", import.meta.url), "utf8"));
  const data = analyzeAigStructure(model);
  const inverted = new Set(model.edges.filter(edge => edge.inverted).map(edge => edge.id));
  const pair = data.reconvergence.results.find(item => item.paths.some(path => path.edgeIds.some(id => inverted.has(id))));
  const view = { data, selectedId: pair.id };
  const geometry = { bounds: { width: model.nodes.length * 140, height: 120 },
    nodes: model.nodes.map(({ id }, i) => ({ ...position(id, i * 140 + 50, 50), shapes: [], labels: [] })),
    edges: model.edges.map(({ id }, i) => ({ id, paths: ["M" + i + ",0 L" + i + ",120"], arrows: [], labels: [] })) };
  const before = structuredClone(geometry);
  const live = createStructurePresentation(geometry, view);
  const svg = renderSvgScene(createAigScene(model, analysis, geometry, {}, null, view));
  for (const id of [pair.stemId, pair.mergeId]) {
    const endpoint = geometry.nodes.find(node => node.id === id);
    assert.ok(svg.includes(serializeSvgPrimitive(label(live, endpoint))));
  }
  assert.match(svg, /<path [^>]*stroke-width="3\.2"[^>]*stroke-dasharray="5 4"[^>]*class="aig-edge-path"/);
  assert.equal(svg.match(/class="aig-edge-hit"/g)?.length, model.edges.length);
  assert.deepEqual(geometry, before);
});
