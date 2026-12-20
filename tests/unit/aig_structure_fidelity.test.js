import assert from "node:assert/strict";
import test from "node:test";
import { instance } from "../../vendor/graphviz/viz.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { buildAigSearchIndex, createAigQuery, searchAigIndex } from "../../src/domains/aig/aig_query.js";
import { projectAigDot } from "../../src/domains/aig/aig_projection.js";
import { createAigScene } from "../../src/domains/aig/aig_scene.js";
import { queryAigView } from "../../src/domains/aig/aig_view_query.js";
import { analyzeAigStructure } from "../../src/domains/aig/structure_analysis.js";
import { createStructureQuery } from "../../src/domains/aig/structure_query.js";
import { graphvizJsonToGeometry } from "../../src/layout/graphviz_geometry.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { renderAigStructureInspector } from "../../src/ui/aig_structure_panels.js";

function readBlock(name, phase) {
  const document = importAigSource([".model pol", ".inputs a b c", ".outputs output9", ".names a b " + name,
    "11 " + phase, ".names " + name + " c output9", "10 1", "01 1", ".end"].join("\n"));
  const query = createAigQuery(document.model, document.analysis);
  const data = analyzeAigStructure(document.model);
  const [block] = data.blocks.results;
  const html = renderAigStructureInspector({ document, query }, { data, query: createStructureQuery(data), selectedId: block.id });
  return { html, block, query };
}

test("formula, pin names and output uses disambiguate internal IDs and literal source names", () => {
  const { html, block, query } = readBlock("n4", 0);
  assert.equal(block.kind, "xnor");
  assert.ok(html.includes("output9 = ¬(c ⊕ internal(n4))"));
  assert.ok(html.includes("internal(n4) = ¬source(n4)"));
  assert.ok(html.includes(">internal(n4)</button>"));
  assert.ok(html.includes("XNOR2 · ¬(c ⊕ internal(n4))"));
  for (const a of [0, 1]) for (const b of [0, 1]) for (const c of [0, 1]) {
    const index = block.inputIds.reduce((mask, id, i) => mask | ((id === "n4" ? a & b : c) << i), 0);
    assert.equal(block.truthTable >> index & 1, c ^ (1 - (a & b)));
  }
  assert.equal(query.nodeById.get(block.rootId).label, "9");
  assert.ok(readBlock("part1", 1).html.includes("output9 = c ⊕ part1"));
  assert.ok(readBlock("1", 1).html.includes("output9 = c ⊕ &quot;1&quot;"));
});

test("only physically reached leaves identify a cut, including functionally redundant inputs", () => {
  const { model } = importAigSource(".model cut\n.inputs a b\n.outputs y\n.names a b p\n11 1\n.names p a y\n10 1\n01 1\n.end");
  const data = analyzeAigStructure(model, { results: 1 });
  assert.equal(data.blocks.status, "complete");
  assert.equal(data.blocks.results.length, 1);
  const [block] = data.blocks.results;
  assert.deepEqual(block.boundaryIds, ["n1", "n3"]);
  assert.deepEqual(createStructureQuery(data).related(["n2"], "block"), []);
  const flipped = analyzeAigStructure({ nodes: [...model.nodes].reverse(), edges: [...model.edges].reverse() }, { results: 1 });
  assert.deepEqual(flipped.blocks, data.blocks);
  const other = importAigSource(".model dangling\n.inputs a b c\n.outputs y\n.names a b x\n10 1\n01 1\n.names c c z\n10 1\n.names x z y\n10 1\n.end");
  const results = analyzeAigStructure(other.model).blocks.results;
  const y = other.model.nodes.find(n => n.kind === "and" && n.label === "y");
  const three = results.find(r => r.rootId === y.id && r.boundaryIds.length === 3);
  assert.deepEqual(three.boundaryIds, ["n1", "n2", "n3"]);
  assert.deepEqual(three.inputIds, ["n1", "n2"]);
});

test("Standard enforces occupied levels across cuts without drawing rank constraints", async () => {
  const text = ".model ranks\n.inputs a b c\n.outputs y\n.names a b p\n11 1\n.names p b q\n11 1\n.names q b r\n11 1\n.names r c y\n11 1\n.end";
  const viz = await instance();
  for (const levelFile of [undefined, { name: "in.level", text: "a 3" }]) {
    const document = { model: importAigSource(text, { levelFile }) };
    const id = label => document.model.model.nodes.find(n => n.kind === "and" && n.label === label).id;
    const roots = [id("p"), id("y")];
    for (const showPath of [undefined, { enabled: true, starts: ["n1"], ends: ["po0"] }]) {
      const { model, analysis } = queryAigView(document, { viewMode: "focused", rootNodeIds: roots,
        faninDepth: 0, fanoutDepth: 0, showPath });
      const options = { viewStyle: "standard" };
      const dot = projectAigDot(model, options);
      assert.equal(projectAigDot({ ...model, nodes: [...model.nodes].reverse(), edges: [...model.edges].reverse() }, options), dot);
      assert.doesNotMatch(projectAigDot(model, { viewStyle: "abc" }), /style=invis/);
      const geometry = graphvizJsonToGeometry(viz.renderJSON(dot));
      const height = id => geometry.nodes.find(n => n.id === id).center.y;
      assert.ok(height(roots[0]) > height(roots[1]));
      assert.equal(geometry.edges.length, model.edges.length);
      const svg = renderSvgScene(createAigScene(model, analysis, geometry, options));
      assert.equal(svg.match(/data-aig-edge=/g).length, model.edges.length);
    }
  }
});

test("a direct source wins over a folded opposite-phase alias mapped to the same name", () => {
  for (const comments of ["# a b", "# a b\n# b input_b", "# b input_b\n# a b"]) {
    const { model, analysis } = importAigSource(".model m\n" + comments + "\n.inputs b\n.outputs y\n.names b a\n0 1\n.names a y\n1 1\n.end");
    const [first] = searchAigIndex(buildAigSearchIndex(model), "b");
    const [positive, inverse] = first.bindings;
    assert.equal(positive.signalId || positive.id, "b");
    assert.equal(positive.inverted, false);
    assert.equal(inverse.signalId, "a");
    assert.equal(inverse.inverted, true);
    const query = createAigQuery(model, analysis);
    assert.equal(query.mappingIndex(first.id, positive), positive.signalId ? 1 : -1);
    assert.equal(query.mappingIndex(first.id, inverse), 0);
    assert.equal(query.mappingIndex(first.id, { ...inverse, inverted: false }), -1);
  }
});
