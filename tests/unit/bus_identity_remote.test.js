import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { readRemoteInspection } from "../../src/app/remote_netlist_inspection.js";
import { createNavigationCommands } from "../../src/app/remote_navigation_commands.js";
import { resolveNetlistObject, resolveNetlistSelection } from "../../src/app/remote_object_queries.js";
import { bindRemoteWorkbench } from "../../src/app/remote_workbench.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const chain = readFileSync(new URL("../fixtures/multibit/identity_a.v", import.meta.url), "utf8");
const fanout = readFileSync(new URL("../fixtures/multibit/identity_d.v", import.meta.url), "utf8");
const mixed = "module t(input [3:0] a,b,output [7:0] y); MACRO u(.A({a,b}),.Y(y)); endmodule";

function workspace(text = chain, side = null) {
  const { modules } = parseVerilog(text);
  const full = buildWorkspaceGraph(modules[0], { moduleLibrary: modules, connectionMode: "bus" });
  const visible = queryNetlistView(full, { mode: "whole" }, { useFanoutHubs: false }).visibleGraph;
  const graph = projectNetlistBuses(visible, full);
  return { graph, full, documentId: "doc", sourceRevision: 7, moduleName: "t", side,
    occurrence: { rootModuleName: "top", occurrencePath: ["u0"] } };
}

function select(view, kind, body = false) {
  const node = view.graph.nodes.find(n => n.gateKind === kind && n.busAdapter);
  const localId = body ? node.id : node.busAdapter.commonNet;
  const selectedRef = { documentId: view.documentId, unitId: "t", kind: body ? "wiring" : "net", localId };
  const id = body ? localId : "net:" + localId;
  return { ...view, selected: body && view.side ? null : id, selectedRef };
}

function read(view, action, ref, opts = {}) {
  return readRemoteInspection({ name: "inspect " + action, args: ref === undefined ? [] : [ref], opts }, view);
}

for (const side of [null, "left", "right"]) {
  test(`remote reads the selected Join trunk and body without creating source objects on ${side || "Single"}`, () => {
    const view = workspace(chain, side);
    const before = structuredClone(view);
    const ordinary = read(view, "show", "net:y[7:0]");
    for (const body of [false, true]) {
      const current = select(view, "join", body);
      const { object, signalIdentity, properties, attributes, connections, timing } = read(current, "show");
      assert.equal(object.side, side === null ? null : side === "left" ? "A" : "B");
      assert.equal(object.kind, body ? "wiring" : "net");
      assert.deepEqual(signalIdentity.primary, { signalId: "y", left: 7, right: 0 });
      assert.equal(read(current, "copy", object.id), "y[7:0]");
      assert.equal(read(current, "copy", JSON.stringify(object)), "y[7:0]");
      for (const field of ["id", "name", "label"]) assert.equal(read(current, "copy", { ...object, field }), object[field]);
      assert.equal(read(current, "tooltip", object).object.id, object.id);
      assert.equal(timing, null);
      assert.equal(new Map(properties).get("Applies to"), "y[7:4]");
      assert.deepEqual(attributes.map(a => a.value).sort(), ["real_sum", "real_y"]);
      const positions = rows => rows.map(({ pin, requestedRange, sourceRange }) => [pin, requestedRange, sourceRange]);
      assert.deepEqual(positions(connections), positions(ordinary.connections));
      const high = connections.find(c => c.pin === "driver" && c.requestedRange.left === 7);
      assert.deepEqual(high.requestedRange, { left: 7, right: 4 });
      assert.equal(high.peerTargets.length, 4);
      const page = read(current, "connections", object, { group: "load" });
      assert.equal(page.total, 8);
      assert.deepEqual(page.items, connections.filter(row => row.pin === "load"));
      assert.deepEqual(read(current, "connections", object, { group: "load", "page-number": "2" }).items, []);
      assert.deepEqual(read(current, "show", "net:y[7:0]"), ordinary);
      assert.equal(read(current, "copy", "net:y[7:4]"), "y[7:4]");
      for (const resolve of [resolveNetlistObject, resolveNetlistSelection]) {
        assert.throws(() => resolve(current, object), { code: "OBJECT_NOT_FOUND" });
      }
    }
    assert.deepEqual(view, before);
  });
}

test("the selected Split and its folded result can be read by the copied name, including unused lanes", () => {
  const view = workspace();
  for (const body of [false, true]) {
    const current = select(view, "split", body);
    const name = read(current, "copy", current.selected);
    assert.equal(name, "sum[7:0]");
    const receipt = read(current, "show", "net:" + name);
    assert.deepEqual(receipt.signalIdentity.primary, { signalId: "sum", left: 7, right: 0 });
    assert.deepEqual(receipt.attributes.map(a => a.value).sort(), ["high_only", "real_sum", "real_y"]);
    assert.deepEqual(read(current, "show"), receipt);
    assert.deepEqual(read(current, "show", name), receipt);
    assert.deepEqual(read(current, "show", { kind: "net", name }), receipt);
    const loads = read(current, "connections", receipt.object, { group: "load" });
    assert.deepEqual(loads.items.map(r => r.requestedRange.left).sort(), [0, 1, 2, 3]);
    assert.throws(() => read(select(view, "join"), "show", "net:" + name), { code: "OBJECT_NOT_FOUND" });
  }
});

test("copy preserves the delimiter and ascending indices of an escaped source", () => {
  const text = String.raw`module t(input [7:0] a,b,input [3:0] c,output [7:0] y);
    wire [0:7] \sum/x ;
    assign \sum/x =a+b;
    assign y={\sum/x [4:7],c};
  endmodule`;
  const view = select(workspace(text), "split");
  const name = read(view, "copy", view.selected);
  assert.equal(name, "\\sum/x [0:7]");
  assert.deepEqual(read(view, "show", name).signalIdentity.primary, { signalId: "sum/x", left: 0, right: 7 });
});

test("the shared result on D supplies both loads without substituting a branch", () => {
  const view = workspace(fanout);
  const selected = { ...view, selected: "net:sum[7:0]", selectedRef: { kind: "net", localId: "sum[7:0]" } };
  const receipt = read(selected, "show");
  assert.equal(read(selected, "copy", receipt.object), "sum[7:0]");
  assert.deepEqual(receipt.signalIdentity.primary, { signalId: "sum", left: 7, right: 0 });
  assert.equal(read(selected, "connections", receipt.object, { group: "load" }).total, 2);
  for (const port of ["y", "z"]) {
    assert.equal(read(selected, "copy", "net:" + port), port);
    assert.equal(read(selected, "connections", "net:" + port, { group: "load" }).total, 1);
  }
  assert.throws(() => read(view, "show", selected.selected), { code: "OBJECT_NOT_FOUND" });
});

test("projection receipts and folded names do not authorize selection, Focused roots or Route net", async () => {
  const view = select(workspace(), "split");
  const execute = createNavigationCommands({
    read: () => view, actions: {}, netRouting: {}, domainWorkbench: { navigation: { read: () => null } }
  });
  const { object } = read(view, "show");
  for (const value of [JSON.stringify(object), "net:sum[7:0]"]) {
    for (const name of ["selection set", "focus add", "net route"]) {
      const args = name === "net route" ? [value, "off"] : [value];
      await assert.rejects(execute({ name, args, opts: {} }), { code: "OBJECT_NOT_FOUND" });
    }
  }
});

test("remote projection receipts expire with the drawing, selection, occurrence, side or document", () => {
  const view = select(workspace(chain, "left"), "join");
  const { object } = read(view, "show");
  const stale = current => assert.throws(() => read(current, "show", object), { code: "STALE_REFERENCE" });
  stale({ ...view, documentId: "other" });
  stale({ ...view, sourceRevision: 8 });
  stale({ ...view, moduleName: "other" });
  stale({ ...view, occurrence: { ...view.occurrence, occurrencePath: ["u1"] } });
  stale({ ...view, occurrence: { ...view.occurrence, rootModuleName: "other" } });
  stale({ ...view, side: "right" });
  stale({ ...view, graph: { ...view.graph } });
  stale({ ...view, graph: view.full });
  stale({ ...view, full: view.graph });
  assert.throws(() => read({ ...view, full: view.graph }, "copy", object.id), { code: "STALE_REFERENCE" });
  stale({ ...view, selected: null, selectedRef: null });
  stale(select(view, "split"));
  stale(select(view, "join", true));
  for (const patch of [{ side: null }, { name: "wrong" }, { kind: "cell" }, { objectRef: view.selectedRef }, { terminalId: "Y" }]) {
    assert.throws(() => read(view, "copy", { ...object, ...patch }), { code: "STALE_REFERENCE" });
  }
  for (const mode of [{ providerTrace: true }, { mode: "hierarchy-overview" }, { mode: "cross-hierarchy-path" }]) {
    const changed = { ...view, graph: { ...view.graph, view: mode } };
    assert.throws(() => read(changed, "show", object.id), { code: "OBJECT_NOT_FOUND" });
    stale(changed);
  }
  assert.throws(() => read(select(view, "split"), "show", object.id), { code: "OBJECT_NOT_FOUND" });
  assert.throws(() => read(view, "copy", { ...object, field: "graph" }), { code: "FIELD_NOT_FOUND" });
  assert.throws(() => read(view, "connections", object, { "page-number": 0 }), { code: "INVALID_ARGUMENT" });
});

test("an anonymous concatenation cannot silently select its first source", () => {
  for (const body of [false, true]) {
    const current = select(workspace(mixed), "join", body);
    const { object, signalIdentity } = read(current, "tooltip", current.selected);
    assert.equal(signalIdentity.primary, null);
    assert.equal(signalIdentity.copyExpression, true);
    assert.equal(signalIdentity.segments.length, 2);
    const page = read(current, "connections", object, { group: "segments" });
    assert.deepEqual(page.items, signalIdentity.segments);
    assert.deepEqual(page.items.map(row => row.position), [0, 4]);
    const copied = read(current, "copy", object);
    assert.equal(copied.replaceAll(" ", ""), "{a,b}");
    for (const action of ["show", "connections"]) {
      assert.throws(() => read(current, action, object), { code: "AMBIGUOUS_OBJECT" });
    }
    assert.throws(() => read(current, "show", "net:" + copied), { code: "OBJECT_NOT_FOUND" });
  }
});

test("a wide concatenation pages ordered provenance without treating it as logical connections", () => {
  const inputs = Array.from({ length: 103 }, (_, i) => "a" + i).join(",");
  const current = select(workspace(`module t(input ${inputs}, output y); MACRO u(.A({${inputs}}),.Y(y)); endmodule`), "join");
  const { object, signalIdentity } = read(current, "tooltip", current.selected);
  assert.equal(signalIdentity.segmentCount, 103);
  assert.equal(signalIdentity.segments.length, 100);
  const page = read(current, "connections", object, { group: "segments", "page-number": 2 });
  assert.equal(page.total, 103);
  assert.deepEqual(page.items.map(row => row.position), [100, 101, 102]);
});

test("the remote command boundary logs a stale bus selection once with the original error and requested side", async () => {
  const view = select(workspace(chain, "right"), "join");
  const ref = read(view, "show").object;
  const job = { id: "request-bus", name: "inspect show", args: [JSON.stringify(ref)], opts: { side: "A" } };
  const logs = [], replies = [], queue = [job];
  const domainWorkbench = { context: () => ({}), navigation: { read: () => null } };
  const navigation = createNavigationCommands({ read: side => ({ ...view, side, compare: true }), domainWorkbench, actions: {} });
  const element = { append() {}, setAttribute() {}, addEventListener() {}, querySelector: () => element };
  const document = { body: element, createElement: () => element, getElementById: () => element };
  const windowTarget = {
    sessionStorage: { getItem: () => null, setItem() {} }, location: { hash: "#ngb=token" },
    history: { replaceState() {} }, performance: { getEntriesByType: () => [] },
    setTimeout: queueMicrotask, setInterval: () => 0, clearInterval() {}, addEventListener() {},
    async fetch(_url, { body }) {
      const request = JSON.parse(body);
      const response = value => ({ ok: true, json: async () => value });
      if (request.op === "join") return response({ page: "p1", connection: "c" });
      if (request.op === "poll") return response(queue.length ? { job: queue.shift() } : { stopping: true });
      if (request.op === "grant") return response({ granted: true });
      if (request.op === "ack") replies.push(request);
      return response({});
    }
  };
  await bindRemoteWorkbench({ document, windowTarget, domainWorkbench, navigation, setStatus() {},
    readNetlist: () => ({ mode: "Compare", documentId: view.documentId, moduleName: "t" }),
    logProcess: (_level, _phase, _message, details) => logs.push(details) });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].error.code, "STALE_REFERENCE");
  assert.equal(logs.length, 1);
  const [details] = logs;
  assert.deepEqual([details.operation, details.requestId, details.documentId, details.side], [job.name, job.id, "doc", "A"]);
  assert.equal(details.error.code, "STALE_REFERENCE");
  assert.ok(details.error.stack);
});
