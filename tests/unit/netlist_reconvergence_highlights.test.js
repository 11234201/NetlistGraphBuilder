import test from "node:test";
import assert from "node:assert/strict";
import { highlightNetlistReconvergence, withReconvergenceExport } from "../../src/ui/netlist_reconvergence_panel.js";
import { registerViewportHost } from "../../src/ui/viewport_host.js";
import { createCanvasSelectionOverlay } from "../../src/render/canvas/canvas_selection_overlay.js";
import { createDisplayScene } from "../../src/render/display_scene.js";
import { createNetlistStructureBridge } from "../../src/app/netlist_structure_bridge.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { createNetlistReconvergenceScope } from "../../src/domains/netlist/reconvergence_scope.js";
import { createNetlistStructureIndex, analyzeNetlistReconvergence } from "../../src/domains/netlist/reconvergence_analysis.js";
import { readReconvergenceDetail } from "../../src/analysis/reconvergence.js";
import { normalizeStructurePolicy } from "../../src/analysis/structure_policy.js";

const mount = () => ({ querySelectorAll: () => [] });
const path = (nodeIds, edgeIds) => ({ nodeIds, edgeIds });

test("netlist witnesses publish independent physical-segment roles to each host and clear without changing source", () => {
  const left = mount(), right = mount(), published = { left: [], right: [] };
  registerViewportHost(left, { setHighlights: value => published.left.push(value) });
  registerViewportHost(right, { setHighlights: value => published.right.push(value) });
  const result = { id: "pair", paths: [path(["s", "a", "t"], ["ea"]), path(["s", "b", "t"], ["eb"])] };
  const graph = { wireRoutes: [{ id: "physical", segments: [
    { id: "trunk", logicalEdgeIds: ["ea", "eb"] }, { id: "left", logicalEdgeIds: ["ea"] }, { id: "right", logicalEdgeIds: ["eb"] }
  ] }] };
  const state = { status: "complete", data: { reconvergence: { results: [result] } }, detail: path(["s", "a", "b", "t"], ["ea", "eb"]) };
  const record = { selected: "pair", context: { graph }, manager: { read: () => state }, scope: {
    displayNodes: new Map(["s", "a", "b", "t"].map(id => [id, { id: "display:" + id }])),
    displayEdges: new Map(["ea", "eb"].map(id => [id, { id }])), hubs: new Map()
  } };
  const before = JSON.stringify({ graph, result });
  highlightNetlistReconvergence(left, record);
  const groups = published.left.at(-1).groups;
  assert.deepEqual(groups.find(group => group.groupClass === "recon-path-a"), { groupClass: "recon-path-a", nodeIds: ["display:a"], wireIds: ["left"] });
  assert.deepEqual(groups.find(group => group.groupClass === "recon-path-b"), { groupClass: "recon-path-b", nodeIds: ["display:b"], wireIds: ["right"] });
  assert.deepEqual(groups.find(group => group.groupClass === "recon-path-shared"), { groupClass: "recon-path-shared", nodeIds: ["display:s", "display:t"], wireIds: ["trunk"] });
  assert.deepEqual(published.right, []);
  const scene = {
    readNodes: () => [{ attributes: { "data-node-id": "display:a" } }],
    readEdges: (start, end) => graph.wireRoutes[0].segments.slice(start, end)
      .map(() => ({ attributes: { "data-wire-route-id": "physical" } }))
  };
  const snapshot = withReconvergenceExport(scene, record);
  highlightNetlistReconvergence(right, { ...record, selected: null });
  assert.deepEqual(published.right, [{ groups: [] }]);
  record.selected = null; highlightNetlistReconvergence(left, record);
  assert.deepEqual(published.left.at(-1), { groups: [] });
  assert.equal(withReconvergenceExport(scene, record), scene);
  const roles = items => items.map(item => item.attributes["data-recon-role"]);
  assert.deepEqual(roles(snapshot.readEdges(1, 3)), ["a", "b"]);
  assert.deepEqual(roles(snapshot.readEdges(0, 1)), ["shared"]);
  assert.deepEqual(roles(snapshot.readNodes(0, 1)), ["a"]);
  assert.equal(JSON.stringify({ graph, result }), before);
});

test("Canvas opaque groups snapshot identifiers, keep selection/counterpart/path, and clear only their own pixels", () => {
  const nodes = ["a", "b", "selected"].map(id => ({ id, x: 0, y: 0, width: 10, height: 10 }));
  const wires = ["wa", "wb"].map(id => ({ id, logicalEdgeIds: [id], points: [{ x: 0, y: 0 }, { x: 10, y: 10 }] }));
  const scene = createDisplayScene({ bounds: { width: 100, height: 100 }, nodes, wireItems: wires });
  const calls = [], painter = {
    drawNodeHighlight: (_ctx, node, _detail, value) => calls.push(["node", node.id, value.groupClass]),
    drawWireHighlight: (_ctx, wire, _detail, _scale, _kind, group) => calls.push(["wire", wire.id, group]),
    drawOverviewHighlights: (_ctx, wires, _scale, group) => calls.push(["overview", wires.map(wire => wire.id), group])
  };
  const context = { canvas: { width: 100, height: 100 }, setTransform() {}, clearRect() {} };
  const overlay = createCanvasSelectionOverlay(scene, painter, context);
  const view = { width: 100, height: 100, dpr: 1, projection: { scale: 1, x: 0, y: 0 } };
  const group = { groupClass: "domain-branch-a", nodeIds: ["a"], wireIds: ["wa"] };
  overlay.setHighlights({ groups: [group], counterpart: { nodeIds: ["b"] }, path: { edgeIds: ["wb"] } });
  overlay.setSelection({ nodeIds: ["selected"] });
  group.nodeIds.push("b"); group.wireIds.push("wb"); group.groupClass = "changed";
  overlay.draw(view, "full");
  assert.deepEqual(calls, [["wire", "wa", "domain-branch-a"], ["node", "a", "domain-branch-a"],
    ["wire", "wb", undefined], ["node", "b", undefined], ["node", "selected", undefined]]);
  assert.throws(() => overlay.setHighlights({ groups: [{ groupClass: "invalid[selector]" }] }), TypeError);
  calls.length = 0; overlay.draw(view, "overview");
  assert.deepEqual(calls[0], ["overview", ["wa"], "domain-branch-a"]);
  overlay.setHighlights({ groups: [] }); calls.length = 0; overlay.draw(view, "full");
  assert.deepEqual(calls, [["wire", "wb", undefined], ["node", "b", undefined], ["node", "selected", undefined]]);
  assert.deepEqual(overlay.getSelection().nodeIds, ["selected"]);
});

test("highlight host failure is logged once with original error and scope, and keeps committed analysis", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "MutationObserver");
  Object.defineProperty(globalThis, "MutationObserver", { configurable: true, value: class { observe() {} } });
  t.after(() => previous ? Object.defineProperty(globalThis, "MutationObserver", previous) : delete globalThis.MutationObserver);
  const { modules } = parseVerilog("module top(input s,output z);wire p,q;BUF a(.A(s),.Y(p));INV b(.A(s),.Y(q));NAND2 m(.A(p),.B(q),.Y(z));endmodule");
  const graph = buildWorkspaceGraph(modules[0]), original = JSON.stringify(graph);
  const scope = createNetlistReconvergenceScope(graph, graph), index = createNetlistStructureIndex(scope.model);
  const report = analyzeNetlistReconvergence(index), result = report.reconvergence.results[0];
  const hostMount = mount(), cause = new Error("original theme failure"), failure = new Error("host highlight failed", { cause });
  const writes = [], logs = [], log = createProcessLog(); let fail = true;
  registerViewportHost(hostMount, { setHighlights(value) { writes.push(value); if (fail) throw failure; } });
  const context = { mount: hostMount, graph, fullGraph: graph, unitId: "top", unitKey: "top", sessionId: "single", sessionReady: true,
    document: { documentId: "doc", sourceRevision: 7 }, selectedNode: () => null };
  const panel = { ownerDocument: { body: { classList: { contains: () => false } } }, hidden: false, addEventListener() {}, dispatchEvent() {} };
  const detail = { addEventListener() {}, replaceChildren() {} };
  let serial = 0;
  const controller = createNetlistStructureBridge({ panel, detail, inCompare: () => false, readContext: () => context,
    feature: { createAnalysisService: () => ({ run: async () => report,
      detail: async item => readReconvergenceDetail(index, item, normalizeStructurePolicy()), dispose() {} }) },
    jobs: { start({ run }) { const context = { signal: new AbortController().signal, documentId: "doc", sourceRevision: 7, jobId: ++serial };
      return { context, promise: run(context).then(value => ({ status: "committed", artifact: { value } })), cancel() {} }; } },
    logProcess(level, phase, message, details) { logs.push({ level, phase, message, details }); log.append({ level, phase, message, details }); }
  });
  await controller.command({ name: "analysis run", args: [], opts: {} });
  await controller.command({ name: "analysis select", args: [result.id], opts: {} });
  controller.refresh(hostMount); controller.refresh(hostMount);
  const failures = logs.filter(row => row.details.operation === "reconvergence.present");
  assert.equal(failures.length, 1); assert.equal(failures[0].details.error, failure);
  assert.equal(failures[0].details.error.cause, cause);
  const exported = JSON.parse(log.toJsonLines()).details;
  assert.equal(exported.side, "single"); assert.equal(exported.documentRevision, 7);
  assert.ok(exported.viewScopeId && exported.resultId === result.id && exported.error.stack);
  assert.equal(exported.error.cause.message, cause.message);
  assert.equal((await controller.command({ name: "analysis status", args: [], opts: {} })).status, "complete");
  assert.ok(writes.at(-1).groups.some(group => group.nodeIds.length));
  fail = false;
  await controller.command({ name: "analysis clear", args: [], opts: {} });
  assert.deepEqual(writes.at(-1), { groups: [] }, "Clear must undo groups applied before a failed repaint");
  await controller.command({ name: "analysis select", args: [result.id], opts: {} });
  controller.refresh(hostMount);
  assert.ok(writes.at(-1).groups.some(group => group.nodeIds.length));
  await controller.command({ name: "analysis clear", args: [], opts: {} });
  assert.deepEqual(writes.at(-1), { groups: [] });
  await controller.command({ name: "analysis select", args: [result.id], opts: {} });
  context.sessionReady = false;
  controller.refresh();
  assert.deepEqual(writes.at(-1), { groups: [] }, "A retired scope must clear its viewport");
  assert.equal(JSON.stringify(graph), original);
});
