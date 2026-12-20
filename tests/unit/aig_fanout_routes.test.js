import assert from "node:assert/strict";
import test from "node:test";
import { instance } from "../../vendor/graphviz/viz.js";
import { createDomainWorkspace } from "../../src/application/domain_workspace.js";
import { createWorkspaceServices } from "../../src/app/workspace_services.js";
import { createDomainWorkspaceDiagnostics } from "../../src/app/domain_workspace_diagnostics.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createDefaultDomainRegistry } from "../../src/bootstrap/default_domains.js";
import { aigFeature } from "../../src/domains/aig/aig_feature.js";
import { projectAigDot } from "../../src/domains/aig/aig_projection.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { createGraphvizRuntime } from "../../src/platform/graphviz_runtime.js";
import { createModuleWorker } from "../helpers/module_worker.js";

const viz = await instance();
function diamond(depth, mixed = false) {
  const lines = [".model deep", ".inputs x0 y0", ".outputs " + (mixed ? "out" : "x" + depth)];
  for (let i = 1; i <= depth; i++) {
    const input = "x" + (i - 1) + " y0 ";
    lines.push(".names " + input + "a" + i, "11 1", ".names " + input + "b" + i, mixed ? "00 1" : "01 1",
      ".names a" + i + " b" + i + " x" + i, "11 1");
  }
  if (mixed) lines.push(".names x" + depth + " x" + depth + " out", "10 1");
  return { text: [...lines, ".end"].join("\n"), name: "deep.blif" };
}

function checkEndpoints(graph, model, style) {
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  const edges = new Map(graph.edges.map(e => [e.id, e]));
  assert.equal(nodes.size, model.nodes.length);
  assert.equal(edges.size, model.edges.length);
  if (style === "standard") {
    const heights = new Map();
    for (const { id, kind, level } of model.nodes) {
      const key = kind === "po" ? "output" : level;
      const y = nodes.get(id).center.y;
      if (heights.has(key)) assert.equal(y, heights.get(key));
      heights.set(key, y);
    }
  }
  // Graphviz clips against the stroked outline. Its decimal coordinates
  // also round independently of the inch-sized node bounding box.
  const near = (x, y, box) => x >= box.x - 3 && x <= box.x + box.width + 3 &&
    y >= box.y - 3 && y <= box.y + box.height + 3;
  for (const source of model.edges) {
    const edge = edges.get(source.id);
    assert.deepEqual([edge.source, edge.target], [source.source, source.target]);
    const driver = nodes.get(edge.source), sink = nodes.get(edge.target);
    assert.ok(driver.center.y > sink.center.y);
    assert.equal(edge.paths.length, 1);
    const path = edge.paths[0];
    assert.equal(path.split("M").length, 2);
    assert.ok(path.includes(" C"));
    const [x, y] = path.slice(1).split(" ")[0].split(",").map(Number);
    assert.ok(near(x, y, driver), "source " + source.id);
    const [arrow] = edge.arrows;
    assert.ok(arrow.points.some(p => near(p.x, p.y, sink)), "target " + source.id);
    const [endX, endY] = path.split(" ").at(-1).split(",").map(Number);
    assert.ok(arrow.points.some(p => Math.hypot(p.x - endX, p.y - endY) < 4), "arrow " + source.id);
  }
}

for (const viewStyle of ["abc", "standard"]) {
  test("deep fanout keeps original curves, arrows and selectable SVG edges in " + viewStyle, async t => {
    const layout = createGraphvizRuntime({
      workerFactory: () => createModuleWorker(new URL("../../src/platform/graphviz_worker.js", import.meta.url))
    });
    t.after(() => layout.dispose());
    const stages = aigFeature.createWorkspaceStages({ layout });
    for (const mixed of [false, true]) {
      const document = await aigFeature.importSource(diamond(mixed ? 100 : 160, mixed));
      const request = { document, session: {}, presentationPolicy: { viewStyle } };
      const view = stages.query(request), { model } = view;
      const original = JSON.stringify(model);
      const diagram = stages.project(view, request);
      const permuted = { ...model, nodes: [...model.nodes].reverse(), edges: [...model.edges].reverse() };
      assert.equal(stages.project({ ...view, model: permuted }, request).dot, diagram.dot);
      assert.ok(diagram.fanout?.stems.size);
      assert.doesNotMatch(projectAigDot(model, { viewStyle }), /fork:/);
      const graph = await stages.layout(diagram, request);
      checkEndpoints(graph, model, viewStyle);
      const byId = new Map(model.edges.map(e => [e.id, e]));
      const phases = new Map();
      for (const [id, route] of diagram.fanout.routes) {
        const phase = byId.get(id).inverted;
        if (phases.has(route.stem)) assert.equal(phases.get(route.stem), phase);
        phases.set(route.stem, phase);
      }
      assert.equal(new Set(phases.values()).size, mixed ? 2 : 1);
      const id = [...diagram.fanout.routes.keys()].at(-1);
      const scene = aigFeature.scene({ document, geometry: graph }, request.presentationPolicy, id);
      const svg = renderSvgScene(scene);
      assert.doesNotMatch(svg, /fork:/);
      assert.equal(svg.match(/class="aig-edge-hit"/g).length, model.edges.length);
      assert.equal(svg.match(/data-aig-node=/g).length, model.nodes.length);
      for (const group of scene.readEdges(0, scene.edgeCount)) {
        const edge = byId.get(group.attributes["data-aig-edge"]);
        const shape = cls => group.children.find(child => child.attributes?.class === cls).attributes;
        assert.equal(shape("aig-edge-hit").d, shape("aig-edge-path").d);
        assert.equal(shape("aig-edge-path")["stroke-dasharray"], edge.inverted ? "5 4" : null);
        assert.equal(shape("aig-selection-halo").visibility, edge.id === id ? "visible" : "hidden");
        assert.ok(group.attributes["aria-label"].includes("slot " + edge.slot));
      }
      assert.equal(JSON.stringify(model), original);
    }
  });
}

test("rank gaps and ordinary graphs retain direct DOT", async () => {
  const { model } = (await aigFeature.importSource(diamond(12))).model;
  const sparse = { ...model, nodes: model.nodes.map(n => ({ ...n, level: n.level * 1000000 })), hasInputLevelOffsets: true };
  for (const data of [model, sparse]) {
    const diagram = aigFeature.projectDiagram({ model: data });
    assert.equal(diagram.dot, projectAigDot(data));
    assert.equal(diagram.fanout, undefined);
  }
});

test("a missing Graphviz branch fails once, retains the previous session and leaves no cached partial layout", async () => {
  const { documents, viewSessions: sessions, workspaceJobs: jobs } = createWorkspaceServices();
  let breakNext = false, saved, calls = 0;
  const layout = { version: "fault", render(dot) {
    calls++;
    const json = viz.renderJSON(dot);
    if (breakNext) {
      breakNext = false;
      saved = json.edges.find(edge => edge.id.endsWith(":stem"));
      json.edges = json.edges.filter(edge => edge !== saved);
    }
    return json;
  } };
  const workspace = createDomainWorkspace({ documents, sessions, jobs, registry: createDefaultDomainRegistry(), layout, onCommit() {} });
  const previous = await workspace.open("aig", diamond(2));
  const log = createProcessLog();
  const diagnostics = createDomainWorkspaceDiagnostics({
    logProcess: (level, phase, message, details) => log.append({ level, phase, message, details }), setStatus() {}
  });
  const restore = { geometryIdentity: {} };
  let context;
  breakNext = true;
  await assert.rejects(workspace.open("aig", diamond(72), restore, value => { context = value; }), error => {
    assert.equal(error.code, "aig.fanout.geometry");
    assert.ok(error.diagnostic.objectId && saved);
    diagnostics.failure(error, "layout", "aig.import", { retainedPreviousView: true }, "error", context);
    return true;
  });
  assert.equal(workspace.read(), previous);
  assert.equal(log.size, 1);
  const { details } = JSON.parse(log.toJsonLines());
  assert.deepEqual(details, log.entries()[0].details);
  assert.equal(details.code, "aig.fanout.geometry");
  assert.notEqual(details.documentId, previous.document.documentId);
  assert.ok(details.jobId && details.sessionId && details.retainedPreviousView);
  assert.match(details.error.stack, /restoreAigFanout/);
  const next = await workspace.open("aig", diamond(72), restore);
  assert.equal(calls, 3);
  checkEndpoints(next.geometry, next.document.model.model);
});
