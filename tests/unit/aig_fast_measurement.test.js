import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createMeasuredDag, MEASUREMENT_PROVENANCE } from "../../tools/research/aig_fast_layout/measurement.mjs";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { projectAigDot } from "../../src/domains/aig/aig_projection.js";
import { graphvizJsonToGeometry } from "../../src/layout/graphviz_geometry.js";
import { instance } from "../../src/platform/graphviz_vendor.js";

function fixture() {
  const model = { nodes: [
    { id: "p", kind: "pi", level: 0, label: "a\\b" },
    { id: "g", kind: "and", level: 1, label: "1" },
    { id: "c", kind: "constant", level: 0, label: "0" }
  ], edges: [
    { id: "e0", source: "p", target: "g", slot: 0, inverted: false },
    { id: "e1", source: "p", target: "g", slot: 1, inverted: true }
  ] };
  const geometry = { kind: "curve-geometry.v1", nodes: model.nodes.slice(0, 2).map((node, index) => {
    const center = { x: 40.13 + index * 80.37, y: 150.77 - index * 70.29 };
    return { id: node.id, width: 50.00004, height: 30.00002, center,
      shapes: index ? [{ type: "ellipse", cx: center.x, cy: center.y, rx: 25, ry: 15 }]
        : [{ type: "polygon", points: [{ x: center.x, y: center.y - 15 },
          { x: center.x - 25, y: center.y + 15 }, { x: center.x + 25, y: center.y + 15 }] }],
      labels: [{ x: center.x, y: center.y + 3.2, text: node.label, fontSize: 12, fontFamily: "Arial", textAnchor: "middle" }] };
  }) };
  return { model, geometry };
}

function deepFreeze(value) {
  if (value && typeof value === "object") { Object.freeze(value); for (const child of Object.values(value)) deepFreeze(child); }
  return value;
}

test("AIG measurement strips placement/routes, preserves literal labels and parallel input polarity", () => {
  const { model, geometry } = fixture();
  const source = structuredClone({ model, geometry });
  for (const key of ["bounds", "edges"]) Object.defineProperty(geometry, key, { get() { throw new Error(`Must not read ${key}`); } });
  for (const node of geometry.nodes) for (const key of ["x", "y"]) {
    Object.defineProperty(node, key, { get() { throw new Error(`Must not read node ${key}`); } });
  }
  deepFreeze(model); deepFreeze(geometry);
  const measured = createMeasuredDag(model, geometry);
  assert.deepEqual(measured.nodes.map(node => node.id), ["g", "p"]);
  assert.deepEqual(measured.edges, model.edges);
  assert.deepEqual(measured.nodes.find(node => node.id === "p").labels[0],
    { x: 0, y: 3.2, text: "a\\b", fontSize: 12, fontFamily: "Arial", textAnchor: "middle" });
  assert.ok(measured.nodes.every(node => !Object.hasOwn(node, "center") && !Object.hasOwn(node, "x") && !Object.hasOwn(node, "y")));
  assert.equal(measured.measurement.independentFontMeasurement, false);
  assert.match(measured.measurement.performanceScope, /excluded/);
  measured.nodes[0].labels[0].text = "new";
  measured.nodes[1].shapes[0].points[0].x = 999;
  assert.equal(geometry.nodes[1].labels[0].text, source.geometry.nodes[1].labels[0].text);
  assert.equal(geometry.nodes[0].shapes[0].points[0].x, source.geometry.nodes[0].shapes[0].points[0].x);
});

test("independent reference-node relocations and array permutations produce identical measured input", () => {
  const { model, geometry } = fixture();
  const shifted = structuredClone(geometry);
  for (const [index, node] of shifted.nodes.entries()) {
    const dx = 16384.17 * (index + 1), dy = -8192.31 * (index + 1);
    node.center.x += dx; node.center.y += dy;
    for (const shape of node.shapes) {
      if (shape.type === "ellipse") { shape.cx += dx; shape.cy += dy; }
      else for (const point of shape.points) { point.x += dx; point.y += dy; }
    }
    for (const label of node.labels) { label.x += dx; label.y += dy; }
  }
  shifted.nodes.reverse();
  assert.deepEqual(createMeasuredDag({ ...model, nodes: [...model.nodes].reverse(), edges: [...model.edges].reverse() }, shifted),
    createMeasuredDag(model, geometry));
  assert.equal(MEASUREMENT_PROVENANCE.relativeCoordinateDecimals, 6);
});

test("Focused constant and boundary semantics survive without importing reference coordinates", () => {
  const { model, geometry } = fixture();
  model.focused = true; model.hasInputLevelOffsets = true;
  model.nodes[2] = { id: "c", kind: "boundary", boundaryDirection: "out", level: 1, label: "cut" };
  const cut = structuredClone(geometry.nodes[1]); cut.id = "c"; cut.labels[0].text = "cut";
  geometry.nodes.push(cut);
  const measured = createMeasuredDag(model, geometry);
  assert.equal(measured.focused, true);
  assert.equal(measured.hasInputLevelOffsets, true);
  assert.equal(measured.nodes.find(node => node.id === "c").boundaryDirection, "out");
  model.nodes[2] = { id: "c", kind: "constant", level: 0, label: "0" };
  geometry.nodes[2].labels[0].text = "0";
  assert.equal(createMeasuredDag(model, geometry).nodes.length, 3);
});

test("measurement rejects incomplete, duplicate, corrupted and misplaced reference identities", () => {
  for (const corrupt of [
    ({ geometry }) => geometry.nodes.pop(),
    ({ geometry }) => geometry.nodes.push(structuredClone(geometry.nodes[0])),
    ({ geometry }) => { geometry.nodes[0].id = "unexpected"; },
    ({ model }) => { model.edges[0].target = "absent"; },
    ({ model }) => { model.edges[1].id = model.edges[0].id; },
    ({ geometry }) => { geometry.nodes[0].labels[0].text = "wrong label"; }
  ]) {
    const input = fixture(); corrupt(input);
    assert.throws(() => createMeasuredDag(input.model, input.geometry), error => {
      assert.equal(error.name, "AigMeasurementError"); assert.equal(error.code, "AIG_MEASUREMENT_INVALID");
      assert.equal(error.operation, "create-measured-aig"); assert.match(error.stack, /measurement.mjs/);
      return true;
    });
  }
});

test("measurement rejects non-finite sizes/points, unsupported paths and invalid edge slots without mutating inputs", () => {
  for (const corrupt of [
    ({ geometry }) => { geometry.nodes[0].width = Infinity; },
    ({ geometry }) => { geometry.nodes[0].center.y = NaN; },
    ({ geometry }) => { geometry.nodes[0].shapes[0].points[0].x = Infinity; },
    ({ geometry }) => { geometry.nodes[1].shapes[0].rx = -1; },
    ({ geometry }) => { geometry.nodes[0].labels[0].fontSize = 0; },
    ({ geometry }) => { geometry.nodes[0].shapes = [{ type: "path", d: "M40,50 L70,90" }]; },
    ({ model }) => { model.edges[0].slot = 2; },
    ({ model }) => { model.edges[0].inverted = 1; }
  ]) {
    const input = fixture(); corrupt(input); deepFreeze(input);
    const before = structuredClone(input);
    assert.throws(() => createMeasuredDag(input.model, input.geometry), { code: "AIG_MEASUREMENT_INVALID" });
    assert.deepEqual(input, before);
  }
});

test("real Standard and Logic View references supply identical isolated node measurements", async () => {
  const text = await readFile(new URL("../fixtures/aig/shared_cone.blif", import.meta.url), "utf8");
  const { model } = importAigSource(text, { format: "blif", name: "shared_cone.blif" });
  const viz = await instance();
  const measured = [];
  for (const viewStyle of ["standard", "abc"]) {
    const rendered = viz.render(projectAigDot(model, { viewStyle }), { format: "json", engine: "dot" });
    assert.equal(rendered.status, "success");
    const geometry = graphvizJsonToGeometry(JSON.parse(rendered.output), { nodeLabels: new Map(model.nodes.map(node => [node.id, node.label])) });
    measured.push(createMeasuredDag(model, geometry));
  }
  assert.deepEqual(measured[0], measured[1]);
});
