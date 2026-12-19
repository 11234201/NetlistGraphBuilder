import test from "node:test";
import assert from "node:assert/strict";
import { createSessionSnapshot } from "../../src/app/sessionState.js";
import { restoreSessionSelection } from "../../src/app/session_view_restore.js";
import { decodeSessionSnapshot, encodeSessionSnapshot } from "../../src/persistence/session_codec.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { findGraphNodesByName, graphNodeToObjectRef } from "../../src/domains/netlist/graph_object_refs.js";
import { createProcessLog } from "../../src/app/processLog.js";

const source = `module top(input a, output y); leaf left(.A(a),.Y(y)); endmodule
  module leaf(input A, output Y); BUF g(.A(A),.Y(Y)); endmodule`;
const model = parseVerilog(source);
const document = { documentId: "design", sourceRevision: 2, model };
const top = model.modules[0];
const ref = { documentId: "design", unitId: "top", kind: "cell", localId: "left", terminalId: "A" };
function archive(selection = ref) {
  const snapshot = createSessionSnapshot({ currentModule: top, document, currentSource: source }, null, selection);
  return decodeSessionSnapshot(encodeSessionSnapshot(snapshot));
}
function recover(saved, extra) {
  const calls = [], log = createProcessLog();
  restoreSessionSelection(saved, { graph: buildSchematicGraph(top), document, sourceIdentity: archive().sourceIdentity,
    setSelectedNode: (...args) => calls.push(args), setSelectedNet: (...args) => calls.push(args),
    logProcess: (level, phase, message, details) => log.append({ level, phase, message, details }), ...extra });
  return { calls, log };
}

test("session selection restores a pin or excluded net without history, preserving only ObjectRef fields", () => {
  const saved = archive({ ...ref, debug: true, overrides: { ignored: true } });
  assert.deepEqual(saved.selectedObjectRef, ref);
  const { calls, log } = recover(saved);
  assert.deepEqual(calls, [["cell:left", false, { objectRef: ref }]]);
  assert.equal(log.size, 0);
  const net = archive({ ...ref, terminalId: undefined, localId: "a", kind: "net" });
  assert.deepEqual(recover(net, { graph: { moduleName: "top", edges: [], unroutedNets: ["a"] } }).calls, [["a", false]]);
  assert.deepEqual(recover(archive(null)).calls, []);
});

test("session restore validates scope, source, object and pin before publishing a selection", () => {
  const saved = archive();
  for (const change of [{ documentId: "other" }, { unitId: "other" }, { occurrencePath: ["wrong"] },
    { localId: "missing" }, { localId: "cell:left" }, { terminalId: "missing" },
    { kind: "input", localId: "input:a", terminalId: undefined }, { kind: "port", localId: "output:y", terminalId: undefined },
    { kind: "net", localId: "ghost", terminalId: undefined }]) {
    const { calls, log } = recover({ ...saved, selectedObjectRef: { ...ref, ...change } });
    assert.deepEqual(calls, []);
    assert.equal(log.size, 1);
    assert.equal(log.entries()[0].details.code, "session.selection-unavailable");
    assert.equal(log.entries()[0].level, "warning");
  }
  assert.deepEqual(recover(saved, { sourceIdentity: { fingerprint: "changed" } }).calls, []);
  assert.deepEqual(recover({ ...saved, unitId: "leaf" }).calls, []);
  assert.deepEqual(recover(decodeSessionSnapshot({ ...saved, version: 1 })).calls, []);
  const missingIdentity = decodeSessionSnapshot({ ...saved, sourceIdentity: null });
  assert.deepEqual(recover(missingIdentity).calls, []);
  const invalid = recover({ ...saved, selectedObjectRef: { ...ref, localId: null } });
  assert.match(invalid.log.entries()[0].details.error.stack, /localId/);
  assert.doesNotMatch(invalid.log.toJsonLines(), /module leaf/);
});

test("escaped port and instance names outrank colliding display IDs for restore and highlighting", () => {
  const text = "module top(input a, input \\input:a , output y, output \\output:y );" +
    " BUF u(.A(a),.Y(y)); BUF \\cell:u (.A(\\input:a ),.Y(\\output:y )); endmodule";
  const doc = { ...document, model: parseVerilog(text) };
  const currentModule = doc.model.modules[0];
  const full = buildSchematicGraph(currentModule);
  for (const graph of [full, { ...full, nodes: full.nodes.toReversed() }]) {
    for (const [kind, localId] of [["input", "input:a"], ["output", "output:y"], ["cell", "cell:u"]]) {
      const target = graph.nodes.find(node => (node.ref?.instance || node.ref?.name) === localId);
      const selection = graphNodeToObjectRef(target, ref);
      const saved = createSessionSnapshot({ currentModule, document: doc, currentSource: text }, null, selection);
      const { calls, log } = recover(saved, { graph, document: doc, sourceIdentity: saved.sourceIdentity });
      assert.deepEqual(calls, [[target.id, false, { objectRef: selection }]]);
      assert.deepEqual(findGraphNodesByName(graph, kind, localId), [target]);
      assert.equal(log.size, 0);
      // Older callers may still supply a graph ID without any name collision.
      assert.deepEqual(findGraphNodesByName(graph, kind, target.id), [target]);
    }
  }
});

test("the saved logical bus range resolves in both Bus and Bits without broadening to the full net", () => {
  const text = "module top(input [3:0] a,output [3:0] y); OP_BUF u(.A(a[3:0]),.Y(y[3:0])); endmodule";
  const model = parseVerilog(text);
  const doc = { ...document, model };
  const bits = buildSchematicGraph(model.modules[0]);
  const snapshot = createSessionSnapshot({ currentModule: model.modules[0], document: doc, currentSource: text },
    null, { ...ref, kind: "net", localId: "a[2:1]", terminalId: undefined });
  const saved = decodeSessionSnapshot(encodeSessionSnapshot(snapshot));
  for (const graph of [bits, projectNetlistBuses(bits)]) {
    const extra = { graph, document: doc, sourceIdentity: saved.sourceIdentity };
    assert.deepEqual(recover(saved, extra).calls, [["a[2:1]", false]]);
    for (const localId of ["a[99]", "a[99:1]", "a[99:0]", "a[-1:2]"]) {
      const outside = { ...saved, selectedObjectRef: { ...saved.selectedObjectRef, localId } };
      const { calls, log } = recover(outside, extra);
      assert.deepEqual(calls, []);
      assert.equal(log.size, 1);
      assert.equal(log.entries()[0].details.reason, "net-range-outside-declaration");
    }
  }
});

test("session restoration distinguishes an escaped scalar from a slice outside an ascending declaration", () => {
  const text = "module top(input [0:3] a,input b,output [0:3] y,output z);" +
    " wire \\a[99:1] ; OP_BUF u(.A(a),.Y(y)); BUF d(.A(b),.Y(\\a[99:1] )); BUF l(.A(\\a[99:1] ),.Y(z)); endmodule";
  const model = parseVerilog(text);
  const doc = { ...document, model };
  const bits = buildSchematicGraph(model.modules[0]);
  const scalar = bits.nodes.find(node => node.ref?.instance === "d").pinEndpoints.find(pin => pin.rawPin === "Y").name;
  for (const graph of [bits, projectNetlistBuses(bits)]) {
    for (const localId of [scalar, "a[0:2]"]) {
      const saved = createSessionSnapshot({ currentModule: model.modules[0], document: doc, currentSource: text },
        null, { ...ref, kind: "net", localId, terminalId: undefined });
      const { calls, log } = recover(saved, { graph, document: doc, sourceIdentity: saved.sourceIdentity });
      assert.deepEqual(calls, [[localId, false]]);
      assert.equal(log.size, 0);
    }
  }
});

test("the same local object cannot migrate to another module occurrence", () => {
  const target = { documentId: "design", unitId: "leaf", kind: "cell", localId: "g", occurrencePath: ["left"] };
  const graph = buildSchematicGraph(model.modules[1]);
  for (const node of graph.nodes) node.ref = { ...node.ref, occurrencePath: ["left"] };
  const saved = { ...archive(target), moduleName: "leaf", unitId: "leaf" };
  const occurrence = { rootModuleName: "top", occurrencePath: ["left"] };
  assert.deepEqual(recover(saved, { graph, occurrence }).calls, [["cell:g", false, { objectRef: target }]]);
  for (const change of [{ rootModuleName: "leaf" }, { occurrencePath: [] }, { occurrencePath: ["right"] }]) {
    assert.deepEqual(recover(saved, { graph, occurrence: { ...occurrence, ...change } }).calls, []);
  }
});
