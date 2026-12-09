import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildModuleConnectivityTemplates } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { buildModuleHierarchy } from "../../src/domains/netlist/module_hierarchy.js";
import { resolveStepIntoPinTarget, resolveStepOutPortTarget } from "../../src/domains/netlist/pin_hierarchy_jump.js";
import { createPinHierarchyNavigation } from "../../src/app/pin_hierarchy_navigation.js";
import { netlistFeature } from "../../src/domains/netlist/netlist_feature.js";
import { createProcessLog } from "../../src/app/processLog.js";

const source = String.raw`
module top(input [7:0] a, input [3:0] b, input [15:0] wide);
  mid u_mid(.a(a), .b(b), .wide(wide));
endmodule
module mid(input [7:0] a, input [3:0] b, input [15:0] wide);
  leaf #(8) \u_sub#0  (.\D/P ({a[7:4], b}));
  leaf #(16) u_wide(.\D/P (wide));
  unknown u_missing(.D(a));
endmodule
module leaf #(parameter WIDTH=8) (input [WIDTH-1:0] \D/P );
endmodule
`;
const mid = { moduleName: "mid", rootModuleName: "top", occurrencePath: ["u_mid"] };

test("steps through effective formal bits, keeping canonical escaped instance and port names", () => {
  const design = parseVerilog(source);
  const snapshot = structuredClone(design);
  const templates = buildModuleConnectivityTemplates(design);
  const target = resolveStepIntoPinTarget(templates, mid, "u_sub#0", "D/P", String.raw`\D/P{7}`);
  assert.equal(target.ok, true);
  assert.deepEqual(target.occurrencePath, ["u_mid", "u_sub#0"]);
  assert.deepEqual(target.signalSpan, { signalId: "D/P", left: 7, right: 7 });
  assert.equal(target.portName, "D/P");
  assert.equal(target.portNet, "D/P[7]");
  assert.deepEqual(resolveStepOutPortTarget(templates, [], target, "D/P", "D/P[7]").netNames, ["a[7]"]);
  const whole = resolveStepOutPortTarget(templates, [], target, "D/P");
  assert.equal(whole.instance, "u_sub#0");
  assert.deepEqual(whole.netNames, ["a[4]", "a[5]", "a[6]", "a[7]", "b[0]", "b[1]", "b[2]", "b[3]"]);
  const wide = resolveStepIntoPinTarget(templates, mid, "u_wide", "D/P");
  assert.deepEqual(wide.signalSpan, { signalId: "D/P", left: 15, right: 0 });
  assert.deepEqual(design, snapshot);
});

test("requires an explicit ambiguous parent and handles top, missing modules and unbound ports", () => {
  const design = parseVerilog(source);
  const templates = buildModuleConnectivityTemplates(design);
  const definition = { moduleName: "leaf" };
  const choose = resolveStepOutPortTarget(templates, buildModuleHierarchy(design), definition, "D/P");
  assert.equal(choose.reason, "ambiguous-parent");
  assert.deepEqual(choose.occurrences.map(item => item.occurrencePath), [["u_mid", "u_sub#0"], ["u_mid", "u_wide"]]);
  const reversed = { ...design, modules: design.modules.toReversed().map(module =>
    ({ ...module, cells: module.cells.toReversed(), ports: module.ports.toReversed() })) };
  assert.deepEqual(resolveStepOutPortTarget(buildModuleConnectivityTemplates(reversed),
    buildModuleHierarchy(reversed), definition, "D/P"), choose);
  assert.equal(resolveStepOutPortTarget(templates, buildModuleHierarchy(design), { moduleName: "top" }, "a").reason, "already-at-top");
  assert.equal(resolveStepIntoPinTarget(templates, mid, "u_missing", "D").reason, "blackbox");
  assert.equal(resolveStepIntoPinTarget(templates, mid, "u_wide", "missing").reason, "unresolved-pin");
});

test("step failure retains the original error and ignores an obsolete or cancelled request", async () => {
  const document = netlistFeature.importSource({ kind: "text", name: "test.v", text: source });
  const graph = { nodes: [{ id: "pin-source", ref: { instance: "u_sub#0", span: { line: 5, column: 3 } } }] };
  const context = { ...mid, document, graph, sessionId: "compare:left", sessionRevision: 7 };
  const hit = { side: "left", kind: "pin", nodeId: "pin-source", pinName: "D/P" };
  const original = Object.assign(new Error("Workspace render failed", { cause: new Error("Mount failed") }), {
    code: "MOUNT_FAILED", sourceText: source
  });
  const log = createProcessLog(), status = [];
  let visible = context, failure = original;
  const step = createPinHierarchyNavigation({
    readContext: () => visible,
    setStatus: message => status.push(message),
    logProcess(level, phase, message, details) {
      assert.equal(details.error, original);
      log.append({ level, phase, message, details });
    },
    async openTarget() { await Promise.resolve(); throw failure; }
  });
  await step(hit);
  const [entry] = log.entries();
  assert.equal(visible.graph, graph);
  assert.equal(entry.details.operation, "hierarchy.step");
  assert.equal(entry.details.code, "hierarchy.step-failed");
  assert.equal(entry.details.error.code, "MOUNT_FAILED");
  assert.equal(entry.details.error.cause.message, "Mount failed");
  assert.match(entry.details.error.stack, /Workspace render failed/);
  assert.equal(entry.details.side, "left");
  assert.equal(entry.details.sessionRevision, 7);
  assert.deepEqual(entry.details.occurrencePath, ["u_mid"]);
  assert.ok(!log.toJsonLines().includes("sourceText"));
  const obsolete = step(hit);
  visible = { ...context, graph: { nodes: [] } };
  await obsolete;
  visible = context;
  failure = new DOMException("Cancelled", "AbortError");
  await step(hit);
  assert.equal(log.size, 1);
  assert.equal(status.length, 1);
});
