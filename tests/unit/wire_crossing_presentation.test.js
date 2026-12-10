import assert from "node:assert/strict";
import test from "node:test";
import { buildWireRoutes } from "../../src/layout/wireRoutes.js";
import { resolveNetlistWireCrossingStyle } from "../../src/domains/netlist/netlist_presentation_policy.js";
import { createNetlistScene, createSchematicRenderPlan, createProgressiveSchematicRenderPlan,
  renderSchematicSvg } from "../../src/domains/netlist/netlist_scene.js";
import { renderSchematicSvg as renderLegacySvg } from "../../src/render/svgRenderer.js";
import { createNetlistNodePrimitive } from "../../src/domains/netlist/netlist_scene_presentation.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";
import { renderSvgSceneIntoMount } from "../../src/render/progressiveSvgRenderer.js";
import { createJunctionPathReader } from "../../src/render/wire_junction_display.js";
import { createAppState } from "../../src/app/appState.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { createGoldenController } from "../../src/app/golden_controller.js";
import { createProcessLog } from "../../src/app/processLog.js";

const line = (id, net, source, points) => ({ id, net, source, target: `sink:${id}`, points, showLabel: false });
const p = (x, y) => ({ x, y });
function graph(edges, layoutProvider = "native-layered") {
  return { moduleName: "crossings", moduleDisplayName: "Crossings", layoutProvider,
    nodes: [], edges, wireRoutes: buildWireRoutes(edges, { measuredRoutes: true }), width: 200, height: 200 };
}
function crossing(provider) {
  return graph([line("h", "horizontal", "left", [p(0, 50), p(100, 50)]),
    line("v", "vertical", "top", [p(50, 0), p(50, 100)])], provider);
}
function dottedCrossing() {
  // A real terminal on a shared trunk requires a dot even with two incident
  // physical segments. A foreign route crossing it must retain its identity.
  return graph([line("h1", "same-name", "left", [p(0, 50), p(50, 50)]),
    line("h2", "same-name", "left", [p(0, 50), p(100, 50)]),
    line("v", "same-name", "top", [p(50, 0), p(50, 100)])]);
}
function freeze(value) {
  if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
function legacySvg(value) {
  return renderLegacySvg(value, { createNodePrimitive: createNetlistNodePrimitive, useWorldBounds: true });
}

test("actual active providers use dots and preserve source geometry; Simple and fallback stay identical", () => {
  for (const provider of ["native-layered", "elk-layered", "simple-layered", "unknown"]) {
    const value = freeze(crossing(provider)), before = structuredClone(value);
    const svg = renderSchematicSvg(value);
    if (["native-layered", "elk-layered"].includes(provider)) {
      assert.equal(resolveNetlistWireCrossingStyle(value), "junctions");
      assert.doesNotMatch(svg, /class="wire-bridge(?:-cutout)?"/);
      assert.doesNotMatch(svg, /class="wire-junction"/);
    } else {
      assert.equal(resolveNetlistWireCrossingStyle(value), "legacy");
      assert.equal(svg, legacySvg(value));
      assert.match(svg, /class="wire-bridge"/);
    }
    assert.deepEqual(value, before);
  }
  const fallback = { ...crossing("simple-layered"), preferredLayoutProvider: "native-layered" };
  assert.equal(renderSchematicSvg(fallback), legacySvg(fallback));
});

test("incomplete legacy physical routes retain their original presentation", () => {
  const cases = [
    value => { delete value.wireRoutes; },
    value => { delete value.wireRoutes[0].junctions; },
    value => { value.wireRoutes[0].treeFallback = true; },
    value => { value.wireRoutes[0].reachableTargetCount = 0; },
    value => { value.wireRoutes[0].netGroupKey = value.wireRoutes[1].netGroupKey; },
    value => { value.wireRoutes.pop(); }
  ];
  for (const change of cases) {
    const value = crossing(); change(value);
    assert.equal(resolveNetlistWireCrossingStyle(value), "legacy");
    assert.equal(renderSchematicSvg(value), legacySvg(value));
  }
});

test("complete measured forests retain dots and unmarked foreign crossings", () => {
  const edges = [line("h1", "bus", "left", [p(0, 50), p(100, 50)]),
    line("h2", "bus", "left", [p(0, 50), p(20, 50)]),
    line("h3", "bus", "left", [p(120, 50), p(200, 50)]),
    line("v", "foreign", "top", [p(50, 0), p(50, 100)])];
  for (const provider of ["native-layered", "elk-layered"]) {
    const value = graph(edges, provider);
    const route = value.wireRoutes.find(({ net }) => net === "bus");
    assert.equal(route.topology, "forest");
    assert.equal(route.componentCount, 2);
    assert.equal(resolveNetlistWireCrossingStyle(value), "junctions");
    const svg = renderSchematicSvg(freeze(structuredClone(value)));
    assert.match(svg, /class="wire-junction" cx="20" cy="50"/);
    assert.match(svg, /class="wire" d="M 120 50 L 200 50"/);
    assert.doesNotMatch(svg, /class="wire-bridge"/);
    for (const incomplete of [{ segmentHitMembership: false }, { componentCount: 1 }, { cycleCount: 1 }]) {
      assert.equal(resolveNetlistWireCrossingStyle({ ...value, wireRoutes: value.wireRoutes.map(item =>
        item === route ? { ...route, ...incomplete } : item) }), "legacy");
    }
  }
});

test("same physical net T and X branches retain their junction, unrelated T and bend contacts do not add dots", () => {
  for (const ends of [[p(50, 0), p(100, 50)], [p(50, 0), p(100, 50), p(50, 100)]]) {
    const value = graph(ends.map((end, i) => line(`fan:${i}`, "fan", "left", [p(0, 50), p(50, 50), end])));
    const svg = renderSchematicSvg(value);
    assert.equal((svg.match(/class="wire-junction"/g) || []).length, 1);
    assert.match(svg, /class="wire-junction" cx="50" cy="50"/);
    assert.doesNotMatch(svg, /class="wire-bridge"/);
  }
  for (const path of [[p(50, 50), p(50, 100)], [p(50, 0), p(50, 50), p(100, 50)]]) {
    const value = graph([line("h", "a", "left", [p(0, 50), p(50, 50)]), line("v", "b", "top", path)]);
    assert.doesNotMatch(renderSchematicSvg(value), /class="wire-(junction|bridge)"/);
  }
});

test("foreign wires leave a small display gap around real dots without changing continuous hit paths or same-net trunks", () => {
  const value = freeze(dottedCrossing()), before = structuredClone(value);
  const svg = renderSchematicSvg(value);
  assert.match(svg, /class="wire-hit-area" d="M 50 0 L 50 100"/);
  assert.match(svg, /class="wire" d="M 50 0 L 50 44 M 50 56 L 50 100"/);
  assert.match(svg, /class="wire" d="M 0 50 L 50 50"/);
  assert.equal((svg.match(/class="wire-junction"/g) || []).length, 1);
  assert.doesNotMatch(svg, /class="wire-bridge"/);
  assert.deepEqual(value, before);
  const reversed = { ...value, wireRoutes: value.wireRoutes.toReversed() };
  assert.match(renderSchematicSvg(reversed), /class="wire" d="M 50 0 L 50 44 M 50 56 L 50 100"/);
});

test("junction gaps cover split segment endpoints, nearby strokes and reversed segments", () => {
  const dots = { physicalOwner: "a", points: [p(0, 50), p(100, 50)], junctions: [p(50, 50)] };
  const read = createJunctionPathReader([dots]);
  assert.equal(read({ physicalOwner: "b", points: [p(50, 0), p(50, 50)] }), "M 50 0 L 50 44");
  assert.equal(read({ physicalOwner: "b", points: [p(50, 100), p(50, 50)] }), "M 50 56 L 50 100");
  assert.equal(read({ physicalOwner: "a", points: [p(50, 0), p(50, 100)] }), null);
  assert.match(read({ physicalOwner: "b", points: [p(55, 0), p(55, 100)] }), /M 55 0 L 55 46.7 M 55 53.3 L 55 100/);
  assert.equal(read({ physicalOwner: "b", points: [p(56, 0), p(56, 100)] }), null);
});

test("overlapping dots belonging to different physical nets retain legacy display", () => {
  const value = graph([...dottedCrossing().edges,
    line("v2", "same-name", "top", [p(50, 0), p(50, 50)])]);
  assert.equal(value.wireRoutes.filter(route => route.junctions.length).length, 2);
  assert.equal(renderSchematicSvg(value), legacySvg(value));
});

test("touching dots use painted coordinates when deciding whether the new display is unambiguous", () => {
  const dots = (distance) => [
    {physicalOwner:"a", points:[p(0, 0), p(20, 0)], junctions:[p(0, 0)]},
    {physicalOwner:"b", points:[p(distance, -10), p(distance, 10)], junctions:[p(distance, 0)]}
  ];
  assert.equal(createJunctionPathReader(freeze(dots(5.6))), null, "tangent circles visually connect");
  assert.equal(createJunctionPathReader(freeze(dots(5.64))), null, "SVG rounds the second dot to 5.6");
  assert.equal(typeof createJunctionPathReader(freeze(dots(5.7))), "function");
  const shifted = dots(5.6).map(wire => ({...wire, junctions:wire.junctions.map(point => ({x:point.x + 2.8, y:point.y}))}));
  assert.equal(createJunctionPathReader(freeze(shifted)), null, "shifted tangent coordinates do not gain a floating-point gap");
});

test("scene, synchronous plan, lazy batches and SVG export share the completed crossing display", async () => {
  const value = dottedCrossing(), expected = renderSchematicSvg(value);
  const scene = createNetlistScene(value);
  assert.equal(renderSvgScene(scene), expected);
  const plan = createSchematicRenderPlan(value);
  assert.equal(plan.openSvg + plan.edges.join("") + plan.betweenGroups + plan.nodes.join("") + plan.closeSvg, expected);
  const progressive = createProgressiveSchematicRenderPlan(value);
  const batches = Array.from({ length: progressive.edgeCount }, (_, i) => progressive.renderEdges(i, i + 1).join(""));
  assert.equal(progressive.openSvg + batches.join("") + progressive.betweenGroups + progressive.closeSvg, expected);
  const exportSvg = createStandaloneSvg(expected);
  assert.match(exportSvg, /class="wire" d="M 50 0 L 50 44 M 50 56 L 50 100"/);
  assert.doesNotMatch(exportSvg, /class="wire-bridge"/);
  const mounted = [], mount = { innerHTML: "", querySelector: () => ({ insertAdjacentHTML: (_, html) => mounted.push(html) }) };
  await renderSvgSceneIntoMount(mount, scene, { threshold: 1, batchSize: 1 });
  assert.equal(mounted.join(""), batches.join(""));
});

test("active render plans preserve the scene's conventional gate symbols", () => {
  const options = {presentationPolicy:{gateSymbolMode:"conventional"}};
  const combine = (plan) => plan.openSvg + plan.edges.join("") + plan.betweenGroups + plan.nodes.join("") + plan.closeSvg;
  for (const provider of ["native-layered", "elk-layered"]) {
    const value = dottedCrossing(); value.layoutProvider = provider;
    value.nodes = [{id:"g", kind:"cell", gateKind:"and", label:"g", x:110, y:0, width:80, height:80, ports:[]}];
    freeze(value);
    const eager = createSchematicRenderPlan(value, options);
    const lazy = createProgressiveSchematicRenderPlan(value, options);
    const lazySvg = lazy.openSvg + lazy.renderEdges(0, lazy.edgeCount).join("") + lazy.betweenGroups +
      lazy.renderNodes(0, lazy.nodeCount).join("") + lazy.closeSvg;
    const expected = renderSchematicSvg(value, options);
    assert.equal(combine(eager), expected, provider);
    assert.equal(lazySvg, expected, provider);
    assert.match(expected, /conventional/);
  }
});

test("dot style has no bridge-count threshold and remains isolated across scenes", () => {
  const value = graph([line("h", "h", "left", [p(0, 50), p(2002, 50)]),
    ...Array.from({ length: 2001 }, (_, i) => line(`v${i}`, `v${i}`, `top${i}`, [p(i + 1, 0), p(i + 1, 100)]))]);
  assert.doesNotMatch(renderSchematicSvg(value), /class="wire-bridge"/);
  assert.match(renderSchematicSvg(dottedCrossing()), /L 50 44 M 50 56/);
  assert.match(renderSchematicSvg(crossing("simple-layered")), /class="wire-bridge"/);
  assert.match(renderSchematicSvg(crossing()), /class="wire" d="M 50 0 L 50 100"/);
});

test("a dot-scene read failure retains the original exception and committed export side in Process Log", () => {
  const value = dottedCrossing(), fault = new Error("fixture point unavailable", { cause: new Error("fixture cause") });
  let failing = false;
  const point = value.wireRoutes.find(route => route.sourceNodeId === "top").segments[0].start;
  Object.defineProperty(point, "x", { get() { if (failing) throw fault; return 50; } });
  const scene = createNetlistScene(value);
  const state = createAppState(DEFAULT_LAYOUT_POLICY), log = createProcessLog();
  state.compare.active = true;
  state.compare.workspaceIdentity = {};
  state.compare.graphs.left = value;
  state.compare.scenes.left = scene;
  const controller = createGoldenController({ state, elements: {}, services: {
    logProcess: (level, phase, message, details) => log.append({ level, phase, message, details }),
    setStatus() {}, browserDownload: { text() { assert.fail("failed export must not download"); } }
  } });
  failing = true;
  controller.exportCurrentSvg("left");
  const [entry] = log.entries({ level: "error", phase: "export" });
  assert.equal(log.size, 1);
  assert.equal(entry.details.operation, "export-svg");
  assert.equal(entry.details.code, "svg.export-failed");
  assert.equal(entry.details.side, "left");
  assert.equal(entry.details.moduleName, "crossings");
  assert.equal(entry.details.error.stack, fault.stack);
  assert.equal(entry.details.error.cause.message, "fixture cause");
  assert.equal(state.compare.graphs.left, value);
  assert.equal(state.compare.scenes.left, scene);
  assert.match(renderSchematicSvg(crossing()), /class="wire" d="M 50 0 L 50 100"/);
});

test("superseded dot-scene batches never read stale geometry", async () => {
  const value = dottedCrossing(), scene = createNetlistScene(value);
  const foreignPoint = value.wireRoutes.find(route => route.sourceNodeId === "top").segments[0].start;
  const mount = { innerHTML: "", querySelector: () => ({ insertAdjacentHTML() { assert.fail("stale insertion"); } }) };
  let current = true;
  const pending = renderSvgSceneIntoMount(mount, scene, { threshold: 1, batchSize: 1, isCurrent: () => current });
  current = false;
  Object.defineProperty(foreignPoint, "x", { get() { throw new Error("stale geometry must not be read"); } });
  assert.equal((await pending).cancelled, true);
});
