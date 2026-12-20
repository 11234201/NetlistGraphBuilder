import assert from "node:assert/strict";
import test from "node:test";
import { createModuleWorker } from "../helpers/module_worker.js";
import { createAppState } from "../../src/app/appState.js";
import { createGoldenController } from "../../src/app/golden_controller.js";
import { createDebugEditing } from "../../src/app/debug_editing.js";
import { createDomainViewCommands } from "../../src/app/domain_view_commands.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";
import { renderSvgScene, svgElement, svgText } from "../../src/render/svg_scene_renderer.js";
import { serializeGolden } from "../../src/domains/netlist/golden_export_runtime.js";
import { createLayoutGolden } from "../../src/domains/netlist/layout_golden.js";

const entry = new URL("../../src/domains/netlist/golden_export_worker.js", import.meta.url);
const scene = (reads = []) => {
  const reader = name => (start, end) => {
    reads.push({ name, start, end });
    return Array.from({ length: end - start }, (_, i) =>
      svgElement("g", { class: name, id: name + (start + i) }, [svgText("<&>")]));
  };
  return { kind: "svg-scene.v1", bounds: { x: -40, y: -50, width: 400, height: 800 }, edgeCount: 19, nodeCount: 23,
    readEdges: reader("edge"), readNodes: reader("node") };
};
function fixture() {
  const state = createAppState();
  const graph = { moduleName: "top", nodes: [{ id: "U", x: 8, y: 50, width: 100, height: 55 }], edges: [] };
  Object.assign(state, { currentModule: { name: "top", displayName: "Top" }, document: { documentId: "doc:1", sourceRevision: 7 },
    singleWorkspaceIdentity: {}, graph, autoGraph: graph, scene: scene() });
  const log = createProcessLog(), downloads = [], statuses = [], cancelled = [];
  const services = { logProcess: (level, phase, message, details) => log.append({ level, phase, message, details }),
    setStatus: text => statuses.push(text), browserDownload: { text: (text, name, mime) => downloads.push({ text, name, mime }) } };
  const activity = createWorkbenchActivity({ delayMs: 0, onCancelled: item => cancelled.push(item) });
  const controller = createGoldenController({ activity, state, services, elements: {}, debugEditing: createDebugEditing("?debug=1"),
    readCompareSource: side => ({ document: { documentId: "snapshot:" + side, sourceRevision: 8 } }) });
  return { state, graph, activity, services, controller, log, downloads, statuses, cancelled };
}

test("standalone overview SVG distinguishes glue from direct wires even when selected", () => {
  const svg = createStandaloneSvg(renderSvgScene(scene()));
  assert.match(svg, /\.edge\.overview-glue \.wire\s*\{\s*stroke-dasharray:\s*6 4;/);
  assert.match(svg, /\.wire\.is-selected \{ stroke: var\(--selected\)/);
});

test("export uses bounded lazy reader batches and the clicked snapshot independently of foreground work", async () => {
  const { activity, state, controller, downloads, statuses, log } = fixture();
  const foreground = activity.begin({ operation: "switch" });
  const reads = [], steps = [];
  state.scene = scene(reads);
  activity.subscribe(value => { if (value.export) steps.push(value.export); });
  activity.subscribe(() => { throw new Error("progress observer"); });
  const pending = controller.exportCurrentSvg();
  assert.equal(reads.length, 0);
  assert.equal(activity.snapshot().export.operation, "export.svg");
  state.graph = { moduleName: "other", nodes: [], edges: [] };
  state.document = { documentId: "doc:2" };
  state.scene = null;
  await pending;
  assert.equal(activity.snapshot().export, null);
  assert.ok(foreground.isCurrent());
  foreground.finish();
  for (const [phase, total] of [["edges", 19], ["nodes", 23]]) {
    assert.ok(steps.some(step => step.phase === phase && step.completed === total && step.total === total));
  }
  assert.ok(reads.length > 2 && reads.every(({ start, end }) => end - start <= 8 && start < end));
  assert.deepEqual(downloads, [{ text: createStandaloneSvg(renderSvgScene(scene())), name: "top-whole.svg", mime: "image/svg+xml" }]);
  assert.equal(log.entries()[0].details.documentId, "doc:1");
  assert.deepEqual(statuses, []);
});

test("independent export cancellation stops lazy reading and a reentrant replacement owns the only download", async () => {
  const { controller, state, activity, cancelled, downloads, log } = fixture();
  const reads = [];
  state.scene = scene(reads);
  const unsubscribe = activity.subscribe(value => {
    if (value.export?.phase === "nodes") activity.cancel(value.export.activityId);
  });
  await controller.exportCurrentSvg();
  unsubscribe();
  assert.ok(reads.length && reads.every(read => read.name === "edge"));
  assert.deepEqual(downloads, []);
  let replacement;
  activity.subscribe(snapshot => {
    if (snapshot.export?.operation === "export.svg" && snapshot.export.phase === "save") replacement = controller.saveLayoutGolden();
  });
  await assert.rejects(controller.exportCurrentSvg(null, true), { name: "AbortError" });
  await replacement;
  assert.deepEqual(downloads.map(value => value.name), ["layout-golden-top.json"]);
  assert.deepEqual(cancelled.map(item => item.code), ["export.svg.cancelled", "export.svg.superseded"]);
  assert.ok(cancelled[1].supersededBy);
  assert.equal(cancelled[0].phase, "nodes");
  assert.equal(cancelled[0].documentRevision, 7);
  const signal = AbortSignal.abort();
  await assert.rejects(controller.saveLayoutGolden(true, { diagnostics: true, signal }), { name: "AbortError" });
  assert.equal(log.entries({ level: "error" }).length, 0);
  assert.equal(activity.snapshot().export, null);
});

test("Compare export errors retain side identity, original cause and phase, remote capture never logs twice", async () => {
  const { activity, state, graph, controller, log, services, downloads, statuses } = fixture();
  const error = new Error("Reader failure", { cause: new Error("underlying failure") });
  state.compare.active = true;
  state.compare.workspaceIdentity = {};
  state.compare.graphs.left = graph;
  state.compare.scenes.left = { ...scene(), readNodes() { throw error; } };
  await assert.rejects(controller.exportCurrentSvg("left", true), value => value === error);
  assert.equal(log.size, 0);
  const pending = controller.exportCurrentSvg("left");
  state.compare.active = false;
  await pending;
  assert.deepEqual(statuses, []);
  const { details } = JSON.parse(log.toJsonLines());
  assert.equal(details.code, "svg.export-failed");
  assert.equal(details.documentId, "snapshot:left");
  assert.equal(details.documentRevision, 8);
  assert.equal(details.phase, "nodes");
  assert.equal(details.error.stack, error.stack);
  assert.equal(details.error.cause.message, "underlying failure");
  assert.ok(details.activityId);
  services.logProcess = () => { throw new Error("sink"); };
  await controller.exportCurrentSvg();
  assert.equal(downloads.length, 1);
  assert.equal(activity.snapshot().export, null);
});

test("Golden Worker encodes only the requested evidence with the same stable JSON as the CLI", async () => {
  const { graph } = fixture();
  const baseGraph = { ...graph, nodes: [{ ...graph.nodes[0], x: 0 }] };
  const messages = [], phases = [];
  const workerFactory = () => createModuleWorker(entry, messages);
  const options = { diagnostics: true, svgSnapshot: renderSvgScene(scene()), baseGraph };
  const { svgSnapshot, ...workerOptions } = options;
  const actual = await serializeGolden({ ...graph, unrelated: () => {} }, workerOptions, {
    workerFactory, svgParts: [svgSnapshot.slice(0, 40), svgSnapshot.slice(40)], onProgress: step => phases.push(step.phase)
  });
  assert.deepEqual(phases, ["snapshot", "quality", "json"]);
  assert.equal(messages[0].options.svgSnapshot, undefined);
  assert.equal(actual, JSON.stringify(createLayoutGolden(graph, options), null, 2));
  assert.equal(JSON.parse(actual).diff.movedNodeCount, 1);
  Object.defineProperty(graph, "edges", { get() { assert.fail("ordinary Golden read routes"); } });
  const compact = await serializeGolden(graph, {}, { workerFactory });
  assert.equal(compact, JSON.stringify(createLayoutGolden(graph), null, 2));
  assert.deepEqual(Object.keys(messages[1].graph), ["moduleName", "moduleDisplayName", "nodes"]);
});

test("AIG exports preserve click-time selection, cancel independently and defer capture failures to the command", async () => {
  const { activity, downloads } = fixture();
  const error = new Error("AIG scene failure");
  const selections = [];
  let selected = "first";
  const workspace = { document: { source: { name: "logic.dot" } }, feature: {
    scene(_workspace, _policy, id) {
      selections.push(id);
      if (id === "broken") throw error;
      return scene();
    }
  } };
  const diagnostics = { context: () => ({ documentId: "aig:doc" }), failure: (...args) => assert.fail(String(args[0])) };
  const commands = createDomainViewCommands({ activity, diagnostics, readWorkspace: () => workspace,
    selectionPolicy: () => ({}), selectedId: () => selected, structure: { view: () => ({}) }, canvas: {}, focused: {},
    download: { text: (...args) => downloads.push(args) } });
  const start = (...args) => commands.routeCommand("exportCurrentSvg", null, args);
  const pending = start();
  selected = "next";
  activity.cancelChannel("export");
  await pending;
  assert.deepEqual(downloads, []);
  const capture = start(null, true);
  selected = "broken";
  assert.equal((await capture).name, "logic.dot.svg");
  await assert.rejects(start(null, true), value => value === error);
  assert.deepEqual(selections, ["first", "next", "broken"]);
  assert.equal(activity.snapshot().export, null);
});

test("diagnostics preserve the original editable badge tables, geometry and scene across yields", async () => {
  const { controller, state, log } = fixture();
  state.timingBadgeChoices.U = "slack";
  state.graphOverrides.nodeProperties.U = { label: "original" };
  const pending = controller.saveLayoutGolden(true, { diagnostics: true });
  state.timingBadgeChoices.U = "arrival";
  state.graphOverrides.nodeProperties.U.label = "changed";
  state.graph = state.scene = null;
  const result = JSON.parse((await pending).text);
  assert.equal(result.layoutOptions.timingBadgeChoices.U, "slack");
  assert.equal(result.layoutOptions.graphOverrides.nodeProperties.U.label, "original");
  assert.equal(result.nodes[0].id, "U");
  assert.equal(result.svgSnapshot, renderSvgScene(scene()));
  assert.ok(result.diff.quality.candidate);
  assert.equal(log.size, 0);
});

test("Golden Worker errors survive transport and cancellation disposes the worker before a late result", async () => {
  const { graph } = fixture();
  await assert.rejects(serializeGolden({ ...graph, nodes: null }, { diagnostics: true }, {
    workerFactory: () => createModuleWorker(entry)
  }), error => error.workerPhase === "quality" && error.stack.includes("createLayoutGolden"));
  let terminated = 0, late;
  const controller = new AbortController();
  const pending = serializeGolden(graph, {}, { signal: controller.signal, workerFactory: () => ({
    postMessage({ id }) { const receive = this.onmessage; late = () => receive({ data: { id, result: "{}" } }); },
    terminate() { terminated++; }
  }) });
  controller.abort();
  late();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(terminated, 1);
  await assert.rejects(serializeGolden(graph, {}, { workerFactory: () => ({
    postMessage({ id }) { this.onmessage({ data: { id, result: "not JSON" } }); }, terminate() {}
  }) }), { code: "golden.invalid-export-reply" });
});
