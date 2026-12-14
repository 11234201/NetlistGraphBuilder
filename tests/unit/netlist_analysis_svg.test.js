import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { withReconvergenceExport } from "../../src/ui/netlist_reconvergence_panel.js";
import { withSchematicExportHighlights } from "../../src/ui/schematic_export_highlights.js";

test("SVG selection and witness roles share paint rules without duplicating wires or altering hit paths", async () => {
  const graph = { moduleName: "bus", width: 440, height: 110, nodes: [
    { id: "s", kind: "input", label: "a", x: 10, y: 30, width: 92, height: 28, busWidth: 8 },
    { id: "t", kind: "output", label: "y", x: 310, y: 26, width: 92, height: 36, busWidth: 8 }
  ], edges: [{ id: "e", source: "s", target: "t", net: "a", label: "a[7:0]", busWidth: 8,
    points: [{ x: 102, y: 44 }, { x: 310, y: 44 }] }] };
  const scene = createNetlistScene(graph);
  const selected = { dataset: { net: "a", edgeId: "e" }, classList: { contains: name => name === "is-selected" } };
  const counterpart = { dataset: { nodeId: "t" },
    classList: { contains: name => ["is-compare-counterpart", "is-compare-unmatched"].includes(name) } };
  const mount = { querySelectorAll: selector => selector.startsWith(".edge") ? [selected] : [selected, counterpart] };
  const highlighted = withSchematicExportHighlights(scene, mount);
  const result = { id: "pair", paths: [{ nodeIds: ["s", "t"], edgeIds: ["e"] }, { nodeIds: ["s", "t"], edgeIds: [] }] };
  const record = { context: { graph }, selected: result.id, scope: {
    displayNodes: new Map(graph.nodes.map(node => [node.id, node])),
    displayEdges: new Map([["e", graph.edges[0]]]), hubs: new Map()
  }, manager: { read: () => ({ status: "complete", data: { reconvergence: { results: [result] } } }) } };
  const exported = withReconvergenceExport(highlighted, record);
  const [wire] = exported.readEdges(0, 1);
  const [node] = exported.readNodes(1, 2);
  assert.equal(wire.attributes["data-recon-role"], "a");
  assert.match(wire.attributes.class, /is-selected/);
  assert.equal(wire.attributes.style, "--wire-width:3px");
  assert.equal(node.attributes["data-recon-role"], "shared");
  assert.match(node.attributes.class, /is-compare-counterpart is-compare-unmatched/);
  assert.deepEqual(wire.children, scene.readEdges(0, 1)[0].children);
  assert.deepEqual(node.children, scene.readNodes(1, 2)[0].children);
  const svg = createStandaloneSvg(renderSvgScene(exported));
  const screen = await readFile(new URL("../../styles.css", import.meta.url), "utf8");
  const selectionRule = css => {
    const rule = css.match(/\.edge\[data-recon-role\]:is\(\.is-selected,\.is-compare-counterpart\)[^{}]*\{([^{}]*)\}/);
    assert.ok(rule);
    assert.match(rule[0], /\.node-selection-outline/);
    assert.match(rule[1], /stroke: var\(--recon-color\)/);
    assert.match(rule[1], /drop-shadow\([^)]*var\(--selected\)/);
    assert.doesNotMatch(rule[0], /wire-hit-area|stroke-width|stroke-dasharray|pointer-events/);
    return rule[0].replace(/\s+/g, " ");
  };
  assert.equal(selectionRule(svg), selectionRule(screen));
});
