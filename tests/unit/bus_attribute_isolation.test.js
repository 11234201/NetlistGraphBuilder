import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inspectNetAttributes } from "../../src/analysis/inspection_attributes.js";
import { createAttributeInspectionLog } from "../../src/app/attribute_inspection_log.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { immutableSnapshot } from "../../src/foundation/immutable_snapshot.js";
import { createSignalIntervalIndex, SIGNAL_INTERVAL_POLICY } from "../../src/netlist/signal_interval_index.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { describeAttributeContent } from "../../src/ui/attributesPanel.js";
import { inspectorFixture } from "../helpers/inspector_fixture.js";

const range = (signalId, left, right) => ({ signalId, left, right });
const pair = (lhsRange, rhsRange, nodeId = "assign:bad") => ({
  nodeId, lhs: lhsRange.signalId, rhs: rhsRange.signalId, lhsRange, rhsRange
});
const values = result => result.attributes.map(entry => entry.value);
const original = readFileSync(new URL("../fixtures/multibit/identity_c.v", import.meta.url), "utf8");
const explicit = readFileSync(new URL("../fixtures/multibit/identity_c_explicit.v", import.meta.url), "utf8");
function build(text = explicit, connectionMode = "bus", showAliases = false) {
  const [module] = parseVerilog(text).modules;
  return { module, graph: buildWorkspaceGraph(module, { connectionMode, showAliases }) };
}

for (const mode of ["bus", "bits"]) {
  test(mode + " keeps unrelated annotations through a narrowing elsewhere in the module", () => {
    for (const text of [original, explicit]) {
      const { graph } = build(text, mode);
      const result = inspectNetAttributes(graph, "z", { onAttributesFailure: assert.fail });
      assert.deepEqual(values(result), ["B", "Z"]);
      assert.equal(result.attributeState, undefined);
      assert.deepEqual(values(inspectNetAttributes(build(text, mode, true).graph, "z")), ["Z"]);
    }
  });

  test(mode + " reports a corrupt pair only at its endpoints and on paths reaching their exact positions", () => {
    const { graph } = build(explicit, mode);
    const bad = pair(range("b", 7, 6), range("y", 1, 1));
    const strict = createSignalIntervalIndex({ drivers: [{ ...bad.lhsRange, id: bad.nodeId, source: bad.rhsRange }] });
    assert.equal(strict.diagnostics[0].code, "interval.record-invalid");
    for (const aliases of [[bad, ...graph.aliases], [...graph.aliases.toReversed(), bad]]) {
      const input = immutableSnapshot({ ...graph, aliases });
      const safe = inspectNetAttributes(input, "z[5:0]", { onAttributesFailure: assert.fail });
      assert.deepEqual(values(safe), ["B", "Z"]);
      assert.deepEqual(values(inspectNetAttributes(input, "y[3:2]", { onAttributesFailure: assert.fail })), ["Y"]);
      const reports = [];
      const affected = inspectNetAttributes(input, "z[7:5]", {
        onAttributesFailure: (error, selected) => reports.push({ error, selected })
      });
      assert.deepEqual(values(affected), ["B", "Z"]);
      assert.equal(affected.attributeState, "partial");
      assert.equal(reports.length, 1);
      assert.deepEqual(reports[0].selected, range("z", 7, 5));
      const issue = reports[0].error.diagnostics[0];
      assert.equal(issue.code, "interval.record-invalid");
      assert.equal(issue.recordId, "assign:bad");
      assert.deepEqual([issue.signalId, issue.left, issue.right], ["b", 7, 6]);
      assert.equal(inspectNetAttributes(input, "y[1]").attributeState, "partial");
      const blocks = describeAttributeContent({ ...affected, kind: "net" }).blocks;
      assert.deepEqual(blocks.map(b => b.kind), ["notice", "annotations"]);
      assert.match(blocks[0].text, /Some attributes/);
    }
  });
}

test("folded records map positions in both directions without using the whole names or directed fill", () => {
  const { graph } = build(`module t(input [0:7] a, output [7:0] y, z);
    // net: a[6], type = attr, tag=inside, tag=inside
    // net: a[3], type = attr, tag=outside
    // net: y, type = attr, tag=target
    // net: z, type = attr, tag=fill
    assign y=a; assign z=a; endmodule`);
  const selected = pair(range("y", 3, 0), range("a", 4, 7), "selected");
  graph.aliases = [selected, { ...selected, nodeId: "second-path" },
    { ...pair(range("z", 3, 0), range("a", 4, 7)), equivalent: false }];
  const result = inspectNetAttributes(graph, "y[1:0]");
  assert.deepEqual(values(result), ["inside", "inside", "target"]);
  assert.deepEqual(result.attributeCoverage, [
    { signalId: "a", name: "a", primary: false, start: 0, count: 2, ranges: [{ left: 6, right: 7 }] },
    { signalId: "y", name: "y", primary: true, start: 2, count: 1, ranges: [{ left: 1, right: 0 }] }
  ]);
  assert.deepEqual(values(inspectNetAttributes(graph, "a[6]")), values(result));
  assert.deepEqual(values(inspectNetAttributes(graph, "y[7:4]")), ["target"]);
  assert.deepEqual(values(inspectNetAttributes(graph, "z")), ["fill"]);
});

test("bad legacy pairs, global limits and array invalidation retain primary annotations", () => {
  const { graph } = build();
  graph.aliases = [{ lhs: "y", rhs: "a", nodeId: "legacy" }];
  assert.equal(inspectNetAttributes(graph, "y").attributeState, "partial");
  assert.deepEqual(values(inspectNetAttributes(graph, "z", { onAttributesFailure: assert.fail })), ["Z"]);
  graph.aliases = [{ lhs: "z", rhs: "b", nodeId: "valid" }];
  assert.deepEqual(values(inspectNetAttributes(graph, "z")), ["B", "Z"]);
  graph.aliases.push(null);
  const uncertain = inspectNetAttributes(graph, "z");
  assert.equal(uncertain.attributeState, "partial");
  assert.deepEqual(values(uncertain), ["B", "Z"]);
  graph.aliases.pop();
  assert.equal(inspectNetAttributes(graph, "z").attributeState, undefined);
  graph.aliases = Array(SIGNAL_INTERVAL_POLICY.maximumRecords + 1);
  const limited = inspectNetAttributes(graph, "z");
  assert.deepEqual(values(limited), ["Z"]);
  assert.equal(limited.attributeDiagnostics[0].code, "interval.record-limit");
});

test("an equal-width but out-of-bounds pair never imports declarations from outside the bus", () => {
  const { graph } = build();
  graph.aliases = [pair(range("y", 3, 0), range("b", 9, 6))];
  const affected = inspectNetAttributes(graph, "y");
  assert.deepEqual(values(affected), ["Y"]);
  assert.equal(affected.attributeDiagnostics[0].recordId, "assign:bad");
  assert.equal(inspectNetAttributes(graph, "b[6]").attributeState, "partial");
  assert.equal(inspectNetAttributes(graph, "b[5:0]", { onAttributesFailure: assert.fail }).attributeState, undefined);
  graph.aliases = [pair(range("y", 3, 0), range("b", Number.NaN, 6))];
  assert.equal(inspectNetAttributes(graph, "b[0]").attributeState, "partial");
  assert.deepEqual(values(inspectNetAttributes(graph, "z", { onAttributesFailure: assert.fail })), ["Z"]);
});

test("unknown record identities report partial results while old whole names retain their rows", () => {
  const graph = { netAttributes: { a: [{ bitTarget: "a[7]", value: "A" }], y: [{ value: "Y" }] },
    aliases: [{ lhs: "y", rhs: "a" }] };
  assert.deepEqual(values(inspectNetAttributes(graph, "y", { onAttributesFailure: assert.fail })), ["A", "Y"]);
  graph.aliases.push(42);
  const result = inspectNetAttributes(graph, "y");
  assert.deepEqual(values(result), ["A", "Y"]);
  assert.equal(result.attributeState, "partial");
  assert.equal(result.attributeDiagnostics[0].code, "interval.record-invalid");
});

test("compact narrowing and extension inherit only equivalent lanes, including very wide buses", () => {
  for (const [from, to, modifier] of [[65537, 65536, ""], [65536, 65537, ""], [4, 8, "signed"]]) {
    const [module] = parseVerilog(`module t(input ${modifier} [${from - 1}:0] a, output [${to - 1}:0] y);
      // net: a[${from - 1}], type = attr, tag=high
      // net: a[0], type = attr, tag=low
      // net: y, type = attr, tag=target
      assign y=a; endmodule`).modules;
    const graph = buildWorkspaceGraph(module, { connectionMode: "bus", showAliases: false, maximumMaterializedBits: 0 });
    const selected = inspectNetAttributes(graph, "y", { onAttributesFailure: assert.fail });
    assert.deepEqual(values(selected), from > to ? ["low", "target"] : ["high", "low", "target"]);
    assert.deepEqual(selected.attributeCoverage[0].ranges, [{ left: Math.min(from, to) - 1, right: 0 }]);
    assert.deepEqual(values(inspectNetAttributes(graph, range("y", to - 1, to - 1))), ["target"]);
  }
});

test("reaching a bad interval through different lanes does not crowd other diagnostics out of the budget", () => {
  const { graph } = build();
  const bad = pair(range("a", 3, 1), range("y", 2, 2));
  graph.aliases.push(bad);
  const result = inspectNetAttributes(graph, "y");
  assert.deepEqual(result.attributeDiagnostics.map(issue => issue.signalId).sort(), ["a", "y"]);
  assert.equal(result.attributeDiagnosticsTruncated, false);
  graph.aliases = Array.from({ length: SIGNAL_INTERVAL_POLICY.maximumDiagnostics + 1 },
    (_, i) => ({ ...bad, nodeId: "bad-" + i }));
  const over = inspectNetAttributes(graph, "y");
  assert.equal(over.attributeDiagnostics.length, SIGNAL_INTERVAL_POLICY.maximumDiagnostics);
  assert.equal(over.attributeDiagnosticsTruncated, true);
  assert.deepEqual(values(over), ["Y"]);
});

test("the folded interval index is reused and long paths stop at the traversal budget", () => {
  let reads = 0;
  const aliases = Array.from({ length: SIGNAL_INTERVAL_POLICY.maximumAliasDepth + 1 },
    (_, i) => ({ nodeId: "pair" + i, get lhsRange() { reads++; return range("n" + i, 0, 0); },
      rhsRange: range("n" + (i + 1), 0, 0) }));
  const graph = { aliases, netAttributes: { n0: [{ value: "kept" }], ["n" + aliases.length]: [{ value: "beyond-limit" }] } };
  const selected = range("n0", 0, 0);
  assert.deepEqual(values(inspectNetAttributes(graph, selected)), ["kept"]);
  const initial = reads;
  assert.ok(initial >= aliases.length);
  assert.equal(inspectNetAttributes(graph, selected).attributeDiagnostics[0].code, "interval.alias-depth-limit");
  assert.equal(reads, initial);
});

test("Inspector keeps valid rows, attributes partial failure once per side, and permits recovery", () => {
  const { module, graph } = build();
  const reports = [], log = createProcessLog();
  const { controller, details } = inspectorFixture(module, graph, {
    logAttributesFailure(entry) {
      reports.push(entry);
      log.append({ level: "warning", phase: "navigation", message: "Partial attributes", details: entry });
      throw new Error("failed sink");
    }
  });
  const bad = pair(range("b", 7, 6), range("y", 1, 1));
  graph.aliases.push(bad);
  for (const side of ["left", "left", "right"]) {
    controller.renderNetSelection("z", side);
    assert.match(details.innerHTML, /Some attributes are unavailable/);
    assert.match(details.innerHTML, /Net attributes/);
    assert.match(details.innerHTML, />Z<\/dd>/);
    assert.doesNotMatch(details.innerHTML, />Y<\/dd>/);
  }
  assert.deepEqual(reports.map(entry => entry.side), ["left", "right"]);
  const entry = JSON.parse(log.toJsonLines().split("\n")[0]).details;
  assert.equal(entry.code, "netlist.attributes-partial");
  assert.equal(entry.operation, "netlist.inspector.attributes");
  assert.equal(entry.error.code, "ATTRIBUTE_ALIAS_INCOMPLETE");
  assert.match(entry.error.stack, /inspection_attributes/);
  assert.equal(entry.error.diagnostics[0].signalId, "b");
  assert.equal(entry.reason, "interval.record-invalid");
  assert.deepEqual(entry.signalRange, range("z", 7, 0));
  graph.aliases.pop();
  controller.renderNetSelection("z", "left");
  assert.doesNotMatch(details.innerHTML, /unavailable/);
  graph.aliases.push(bad);
  controller.renderNetSelection("z", "left");
  assert.equal(reports.length, 3);
});

test("one unreadable alias preserves other declarations and the original failure without mutating its cause", () => {
  const { graph } = build();
  const failure = Object.assign(new Error("lost alias", { cause: new Error("lost snapshot") }), { code: "MISSING_ALIAS" });
  const reports = [];
  const begin = createAttributeInspectionLog(entry => reports.push(entry));
  Object.defineProperty(graph.netAttributes, "b", { get() { throw failure; } });
  const query = () => {
    const request = begin(graph, "right", { moduleName: "t", netName: "z" });
    const result = inspectNetAttributes(graph, "z", request);
    request.finish();
    return result;
  };
  failure.name = "AbortError";
  query();
  assert.equal(reports.length, 0);
  failure.name = "Error";
  assert.deepEqual(values(query()), ["Z"]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].error, failure);
  assert.equal(reports[0].error.cause.message, "lost snapshot");
});
