import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { parseLiberty } from "../../src/parser/liberty_parser.js";
import { buildLibertyModel } from "../../src/infer/liberty_model.js";
import { queryCrossHierarchyPath } from "../../src/domains/netlist/cross_hierarchy_path.js";
import { SHOW_PATH_POLICY } from "../../src/contracts/show_path.js";
import { buildModuleConnectivityTemplates, getHierarchyTemplatePathFacts } from "../../src/domains/netlist/hierarchy_connectivity.js";

const source = `
module leaf(input a, output y);
  BUF_X1 gate0(.A(a), .Z(y));
endmodule
module mid(input a, output y);
  leaf u_leaf(.a(a), .y(y));
endmodule
module tile(input a, output y);
  mid u_mid(.a(a), .y(y));
endmodule
module top(input a, output yl, output yr);
  tile u_left(.a(a), .y(yl));
  tile u_right(.a(a), .y(yr));
endmodule`;
const port = (localId, unitId = "top", occurrencePath = []) => ({ documentId: "test-design", kind: "port", localId, unitId, occurrencePath });
const pin = (localId, terminalId, unitId = "leaf", occurrencePath = []) =>
  ({ ...port(localId, unitId, occurrencePath), kind: "cell", terminalId });
const left = ["u_left", "u_mid", "u_leaf"], right = ["u_right", "u_mid", "u_leaf"];
const query = (design, starts, ends, options = {}) => queryCrossHierarchyPath(design,
  { documentId: "test-design", rootModuleName: "top", starts, ends, ...options });
const leaves = result => result.visibleGraph.nodes.filter(node => node.kind === "cell");
const leafPaths = result => leaves(result).map(node => node.hierarchyPath);

test("the proven path crosses four levels and retains distinct repeated occurrences", async () => {
  const design = parseVerilog(source), snapshot = JSON.stringify(design);
  const templates = buildModuleConnectivityTemplates(design);
  const both = await query(design, [port("a")], [port("yr"), port("yl")], { templates });
  assert.equal(both.path.status, "complete");
  assert.deepEqual(leafPaths(both), [left, right]);
  assert.equal(new Set(leaves(both).map(node => node.id)).size, 2);
  for (const node of leaves(both)) {
    assert.deepEqual(node.objectRef, { documentId: "test-design", unitId: "leaf", kind: "cell",
      localId: "gate0", occurrencePath: node.hierarchyPath });
    assert.equal(both.projectionMap.get(node.id), node.objectRef);
    assert.deepEqual(node.portDescriptors.map(port => port.pin), ["A", "Z"]);
  }
  const rightOnly = await query(design, [port("a")], [port("yr")], { templates });
  assert.equal(rightOnly.path.status, "complete");
  assert.deepEqual(leafPaths(rightOnly), [right]);
  const nodes = new Map(rightOnly.visibleGraph.nodes.map(node => [node.id, node]));
  assert.equal(rightOnly.visibleGraph.edges.length, 8);
  for (const edge of rightOnly.visibleGraph.edges) {
    assert.ok(nodes.has(edge.source) && nodes.has(edge.target));
    if (nodes.get(edge.source).kind === "cell") assert.equal(edge.sourcePin, "Z");
    if (nodes.get(edge.target).kind === "cell") assert.equal(edge.targetPin, "A");
  }
  assert.equal(JSON.stringify(design), snapshot);
});

test("explicit pins, one-sided queries and ordered checkpoints have directional meaning", async () => {
  const design = parseVerilog(source), templates = buildModuleConnectivityTemplates(design);
  const path = await query(design, [pin("gate0", "Z", "leaf", left)], [port("yl")], { templates });
  assert.equal(path.path.status, "complete");
  assert.deepEqual(leaves(path)[0].portDescriptors.map(port => port.pin), ["Z"]);
  assert.deepEqual(leafPaths(await query(design, [], [port("yr")], { templates })), [right]);
  assert.deepEqual(leafPaths(await query(design, [port("a")], [], { templates })), [left, right]);
  const through = [pin("gate0", "A", "leaf", right), pin("gate0", "Z", "leaf", right)];
  const ordered = await query(design, [port("a")], [port("yl"), port("yr")], { templates, through });
  assert.equal(ordered.path.status, "complete");
  assert.deepEqual(leafPaths(ordered), [right]);
  assert.equal(ordered.path.ends.find(row => row.objectRef.localId === "yl").reachable, false);
  assert.equal((await query(design, [port("a")], [port("yr")], {
    templates, through: [...through].reverse()
  })).path.status, "no-path");
});

test("one-sided reports list proven endpoints once in either direction, independently of drawing limits", async () => {
  const design = parseVerilog(source), templates = buildModuleConnectivityTemplates(design);
  const { path } = await query(design, [port("a")], [], { templates });
  assert.deepEqual([path.automaticStarts, path.startCount, path.automaticEnds, path.endCount], [false, 1, true, 2]);
  assert.deepEqual(path.ends.map(row => row.label), ["top/yl", "top/yr"]);
  for (const row of path.ends) {
    assert.ok(row.reachable && path.nodeIds.has(row.displayId));
    assert.equal(row.distancesAvailable, false);
    assert.equal(row.objectRef.unitId, "top");
  }
  const reverse = await query(design, [], [port("yr"), port("yl")], { templates });
  assert.deepEqual([reverse.path.automaticStarts, reverse.path.startCount, reverse.path.automaticEnds,
    reverse.path.endCount], [true, 1, false, 2]);
  assert.deepEqual(reverse.path.starts.map(row => row.label), ["top/a"]);
  const limited = await query(design, [port("a")], [], { templates, limits: { maximumVisibleNodes: 1 } });
  assert.deepEqual(limited.path.reasons, ["visible-node-limit"]);
  assert.deepEqual(limited.path.ends.map(row => row.id), path.ends.map(row => row.id));
  assert.ok(limited.path.ends.every(row => row.reachable && !row.displayId));
  assert.equal(limited.path.endpointsTruncated, false);
});

test("incomplete searches never turn the search frontier or black boxes into automatic endpoints", async () => {
  const design = parseVerilog(source);
  for (const [limits, reason] of [[{ maximumVisitedStates: 2 }, "visited-state-limit"],
    [{ maximumCrossedLevels: 1 }, "crossed-level-limit"]]) {
    const { path } = await query(design, [port("a")], [], { limits });
    assert.ok(path.reasons.includes(reason));
    assert.equal(path.endCount, 0);
    assert.deepEqual(path.ends, []);
  }
  const mixed = parseVerilog("module top(input a, output y,z); Mystery u(.A(a), .Z(y)); assign z=a; endmodule");
  const { path } = await query(mixed, [port("a")], [], {
    graphOverrides: { cellPinDirections: { u: { A: "input", Z: "output" } } }
  });
  assert.equal(path.status, "partial");
  assert.ok(path.reasons.includes("blackbox-boundary"));
  assert.deepEqual(path.ends.map(row => row.label), ["top/z"]);
  assert.equal(path.ends[0].reachable, true);
});

test("verified sequential boundaries report the exact pin in each direction", async () => {
  const design = parseVerilog("module top(input d,clk, output q); DFF state(.D(d),.CK(clk),.Q(q)); endmodule");
  const forward = await query(design, [port("d"), port("clk")], []);
  assert.deepEqual(forward.path.ends.map(row => row.label).sort(), ["top/state/CK", "top/state/D"]);
  assert.equal(new Set(forward.path.ends.map(row => row.id)).size, 2);
  assert.equal(new Set(forward.path.ends.map(row => row.displayId)).size, 1);
  const reverse = await query(design, [], [port("q")]);
  assert.deepEqual(reverse.path.starts.map(row => row.label), ["top/state/Q"]);
});

test("the automatic endpoint count survives the report cap and a clipped drawing", async () => {
  const limit = SHOW_PATH_POLICY.maximumReportedEndpoints;
  const outputs = Array.from({ length: limit + 1 }, (_, i) => "y" + String(i).padStart(4, "0")).reverse();
  const design = parseVerilog(`module top(input a, output ${outputs.join(",")});
    ${outputs.map(name => "assign " + name + "=a;").join("\n")}
    endmodule`);
  const { path } = await query(design, [port("a")], [], {
    limits: { maximumVisitedStates: 2 * outputs.length + 2, maximumVisibleNodes: 1 }, yieldControl: async () => {}
  });
  assert.deepEqual(path.reasons, ["visible-node-limit"]);
  assert.equal(path.endCount, limit + 1);
  assert.equal(path.ends.length, limit);
  assert.equal(path.endpointsTruncated, true);
  assert.deepEqual(path.ends.map(row => row.objectRef.localId), outputs.reverse().slice(0, limit));
});

test("cross-hierarchy reports retain explicit terminals even when several end at one displayed cell", async () => {
  const design = parseVerilog(source);
  const ends = ["A", "Z", "missing", undefined].map(terminal => pin("gate0", terminal, "leaf", right));
  const { path } = await query(design, [port("a")], ends);
  const rows = new Map(path.ends.map(row => [row.objectRef.terminalId, row]));
  const cell = "top/u_right/u_mid/u_leaf/gate0";
  assert.equal(rows.size, 4);
  assert.equal(rows.get("A").displayId, rows.get("Z").displayId);
  assert.ok(rows.get("A").displayId);
  for (const terminal of ["A", "Z", "missing"]) {
    assert.equal(rows.get(terminal).name, cell + "/" + terminal);
    assert.equal(rows.get(terminal).label, cell + "/" + terminal);
  }
  assert.equal(rows.get(undefined).label, cell);
  assert.equal(rows.get("missing").reachabilityUnknown, true);
  const clipped = await query(design, [port("a")], ends.slice(0, 2), { limits: { maximumVisibleNodes: 1 } });
  assert.deepEqual(clipped.path.ends.map(row => row.label).sort(), [cell + "/A", cell + "/Z"]);
});

test("the ordered report counts endpoints only on the correct side of all checkpoints", async () => {
  const design = parseVerilog(`module top(input a, output y);
    wire n1,n2;
    BUF_X1 first(.A(a),.Z(n1));
    BUF_X1 checkpoint(.A(n1),.Z(n2));
    BUF_X1 last(.A(n2),.Z(y));
    endmodule`);
  const result = await query(design, [port("a"), pin("last", "A", "top")],
    [pin("first", "Z", "top"), port("y")], { through: [pin("checkpoint", "Z", "top")] });
  assert.equal(result.path.status, "complete");
  assert.deepEqual(leaves(result).map(node => node.objectRef.localId), ["checkpoint", "first", "last"]);
  const rows = side => Object.fromEntries(result.path[side].map(row => [row.objectRef.localId, row.reachable]));
  assert.deepEqual(rows("starts"), { a: true, last: false });
  assert.deepEqual(rows("ends"), { first: false, y: true });
  for (const row of [...result.path.starts, ...result.path.ends]) {
    assert.ok(result.path.nodeIds.has(row.displayId), "the endpoint is drawn even when only visited mid-path");
    assert.equal(row.reachabilityUnknown, false);
  }
});

test("ascending formal indices and concatenated actual slices match only their positional lanes", async () => {
  const design = parseVerilog(`
module lane(input [0:1] a, output [1:0] y);
  BUF_X1 hi(.A(a[0]), .Z(y[1]));
  BUF_X1 lo(.A(a[1]), .Z(y[0]));
endmodule
module top(input [3:0] a, output [1:0] y);
  lane u_lane(.a({a[0],a[3]}), .y(y));
endmodule`);
  const templates = buildModuleConnectivityTemplates(design);
  const facts = getHierarchyTemplatePathFacts(templates.get("top"));
  const select = (localId, bit) => ({ ref: port(localId), signalSpan: { signalId: facts.getSignalId(localId), left: bit, right: bit } });
  const result = await query(design, [select("a", 0)], [select("y", 1)], { templates });
  assert.equal(result.path.status, "complete");
  assert.equal(result.path.starts[0].label, "top/a[0]");
  assert.equal(result.path.ends[0].label, "top/y[1]");
  const automatic = await query(design, [select("a", 0)], [], { templates });
  assert.deepEqual(automatic.path.ends.map(row => row.label), ["top/y[1]"]);
  const reverse = await query(design, [], [select("y", 1)], { templates });
  assert.deepEqual(reverse.path.starts.map(row => row.label), ["top/a[0]"]);
  assert.deepEqual(leaves(result).map(node => node.objectRef.localId), ["hi"]);
  const wrongBit = await query(design, [select("a", 0)], [select("y", 0)], { templates });
  assert.equal(wrongBit.path.status, "no-path");
  assert.equal(wrongBit.path.boundaryDiagnosticCount, 0);
  assert.deepEqual(wrongBit.visibleGraph.nodes, []);
});

test("a terminal's explicit signal range can select a resolved lane without warning about other lanes", async () => {
  const design = parseVerilog(`module lane(input [1:0] a, output [1:0] y); assign y=a; endmodule
    module top(input [1:0] a, output [1:0] y); lane u_lane(.a({a[1],a[0]}), .y(y)); endmodule`);
  const templates = buildModuleConnectivityTemplates(design);
  const facts = getHierarchyTemplatePathFacts(templates.get("top"));
  const select = (left, right) => ({ ref: pin("u_lane", "a", "top"),
    signalSpan: { signalId: facts.getSignalId("a"), left, right } });
  const result = await query(design, [select(0, 0)], [port("y[0]")], { templates });
  assert.equal(result.path.starts[0].label, "top/u_lane/a[0]");
  assert.equal(result.path.status, "complete", JSON.stringify(result.path.boundaryDiagnostics));
  assert.equal(result.path.boundaryDiagnosticCount, 0);
  const partial = await query(design, [select(2, 0)], [port("y[0]")], { templates });
  assert.equal(partial.path.starts[0].label, "top/u_lane/a[2:0]");
  assert.equal(partial.path.status, "partial");
  assert.ok(partial.path.reasons.includes("unresolved-signal-range"));
});

test("a signal range cannot redirect a canonical net endpoint to a different net", async () => {
  const design = parseVerilog(`module top(input [1:0] a,b, output y); BUF_X1 gate0(.A(b[0]),.Z(y)); endmodule`);
  const templates = buildModuleConnectivityTemplates(design);
  const facts = getHierarchyTemplatePathFacts(templates.get("top"));
  const bit = { signalId: facts.getSignalId("b"), left: 0, right: 0 };
  const select = localId => ({ ref: { ...port(localId), kind: "net" }, signalSpan: bit });
  const redirected = await query(design, [select("a")], [port("y")], { templates });
  assert.equal(redirected.path.status, "partial");
  assert.ok(redirected.path.reasons.includes("unresolved-signal-range"));
  assert.deepEqual(redirected.visibleGraph.edges, []);
  const differentLane = await query(design, [select("b[1]")], [port("y")], { templates });
  assert.equal(differentLane.path.status, "partial");
  assert.deepEqual(differentLane.visibleGraph.edges, []);
  const qualified = await query(design, [select(bit.signalId)], [port("y")], { templates });
  assert.equal(qualified.path.status, "complete");
  assert.deepEqual(leaves(qualified).map(node => node.objectRef.localId), ["gate0"]);
});

test("unrelated inputs return a clean no-path and budget warnings are bounded", async () => {
  const design = parseVerilog(source), templates = buildModuleConnectivityTemplates(design);
  const noPath = await query(design, [pin("gate0", "Z", "leaf", right)], [port("yl")], { templates });
  assert.equal(noPath.path.status, "no-path");
  assert.deepEqual(noPath.path.reasons, []);
  assert.equal(noPath.path.distancesAvailable, false);
  for (const row of [...noPath.path.starts, ...noPath.path.ends]) {
    assert.equal(row.reachable, false);
    assert.equal(row.reachabilityUnknown, false);
  }
  const depth = await query(design, [port("a")], [port("yr")], { templates, limits: { maximumCrossedLevels: 5 } });
  assert.equal(depth.path.status, "partial");
  assert.deepEqual(depth.visibleGraph.edges, []);
  assert.ok(depth.path.reasons.includes("crossed-level-limit"));
  const nodeLimit = await query(design, [port("a")], [port("yr")], { templates, limits: { maximumVisibleNodes: 3 } });
  assert.equal(nodeLimit.visibleGraph.nodes.length, 3);
  assert.ok(nodeLimit.path.reasons.includes("visible-node-limit"));
  const clipped = await query(design, [port("a"), pin("gate0", "Z", "leaf", right)], [port("yl")],
    { templates, limits: { maximumVisibleNodes: 1 } });
  assert.equal(clipped.path.status, "partial");
  assert.equal(clipped.path.ends[0].displayId, undefined);
  assert.equal(clipped.path.ends[0].reachable, true);
  for (const row of clipped.path.starts) {
    assert.equal(row.distancesAvailable, false);
    assert.equal(row.reachable, row.objectRef.localId === "a");
    assert.equal(row.reachabilityUnknown, false, "display limits do not invalidate search evidence");
  }
  const stateLimit = await query(design, [port("a")], [port("yr")], { templates, limits: { maximumVisitedStates: 6 } });
  assert.equal(stateLimit.path.work.visitedStates, 6);
  assert.ok(stateLimit.path.reasons.includes("visited-state-limit"));
  for (const { path } of [depth, stateLimit]) {
    for (const row of [...path.starts, ...path.ends]) {
      assert.equal(row.reachable, false);
      assert.equal(row.reachabilityUnknown, true);
    }
  }
  // The walks have met, but neither has reached the opposite endpoint.
  const meeting = await query(design, [port("a")], [port("yl")], { templates, limits: { maximumVisitedStates: 33 } });
  assert.deepEqual(meeting.path.reasons, ["visited-state-limit"]);
  for (const row of [...meeting.path.starts, ...meeting.path.ends]) {
    assert.equal(row.displayId, undefined);
    assert.equal(row.reachable, true);
    assert.equal(row.reachabilityUnknown, false);
  }
  for (const result of [depth, nodeLimit, stateLimit]) {
    assert.equal(result.path.code, "show-path.budget-truncated");
    assert.equal(result.path.operation, "show-path.cross-hierarchy");
    assert.equal(result.path.boundaryDiagnostics[0].severity, "warning");
  }
});

test("blackboxes, unverified port connections and directed cycles never invent paths", async () => {
  const blackbox = parseVerilog("module top(input a, output y); Mystery mystery(.A(a), .Z(y)); endmodule");
  const opaque = await query(blackbox, [port("a")], [port("y")], {
    graphOverrides: { cellPinDirections: { mystery: { A: "input", Z: "output" } } }
  });
  assert.equal(opaque.path.status, "partial");
  assert.ok(opaque.path.reasons.includes("blackbox-boundary"));
  assert.deepEqual(opaque.visibleGraph.edges, []);
  assert.ok(opaque.path.boundaryDiagnostics.some(issue => issue.objectRef?.localId === "mystery"));

  const mismatch = parseVerilog(`module child(input [1:0] a, output y); assign y=a[0]; endmodule
    module top(input a, output y); child u_child(.a(a), .y(y)); endmodule`);
  const result = await query(mismatch, [port("a")], [port("y")]);
  assert.equal(result.path.status, "partial");
  assert.ok(result.path.reasons.includes("unresolved-port-binding"));
  assert.deepEqual(result.visibleGraph.edges, []);

  const loop = parseVerilog(`module top(input a, output y); wire n0,n1;
    OR2_X1 u_or(.A1(a),.A2(n1),.ZN(n0)); BUF_X1 u_buf(.A(n0),.Z(n1)); assign y=n1;
    endmodule`);
  const cyclic = await query(loop, [port("a")], [port("y")]);
  assert.equal(cyclic.path.status, "partial");
  assert.ok(cyclic.path.starts[0].reachable && cyclic.path.ends[0].reachable);
  assert.ok(cyclic.path.reasons.includes("combinational-cycle"), JSON.stringify(cyclic.path.boundaryDiagnostics));
  assert.equal(leaves(cyclic).length, 2);
});

test("permutations preserve canonical path IDs, edges and visited work", async () => {
  const design = parseVerilog(source), permutation = structuredClone(design);
  permutation.modules.reverse();
  for (const module of permutation.modules) {
    module.cells.reverse();
    module.ports.reverse();
    for (const cell of module.cells) cell.pins.reverse();
  }
  const before = await query(design, [port("a")], [port("yl"), port("yr")]);
  const after = await query(permutation, [port("a")], [port("yr"), port("yl")]);
  assert.deepEqual(after.visibleGraph.nodes, before.visibleGraph.nodes);
  assert.deepEqual(after.visibleGraph.edges, before.visibleGraph.edges);
  assert.deepEqual(after.path.work, before.path.work);
});

test("Liberty outputs retain only their verified dependencies", async () => {
  const design = parseVerilog(`module top(input a,b, output x,y);
    PAIR gates(.A(a),.B(b),.X(x),.Y(y));
    endmodule`);
  const cellLibrary = buildLibertyModel(parseLiberty(`library(sample) { cell(PAIR) {
    pin(A) { direction : input; } pin(B) { direction : input; }
    pin(X) { direction : output; function : "A"; } pin(Y) { direction : output; function : "B"; }
  } }`));
  const proven = await query(design, [port("a")], [port("x")], { cellLibrary });
  assert.equal(proven.path.status, "complete");
  assert.deepEqual(leaves(proven)[0].portDescriptors.map(port => port.pin), ["A", "X"]);
  const wrong = await query(design, [port("a")], [port("y")], { cellLibrary });
  assert.equal(wrong.path.status, "no-path");
  assert.deepEqual(wrong.visibleGraph.edges, []);
  const cellConfig = { cells: { PAIR: { gateKind: "BLACKBOX", pins: {} } } };
  const blocked = await query(design, [port("a")], [port("x")], { cellLibrary, cellConfig });
  assert.ok(blocked.path.reasons.includes("blackbox-boundary"));
  assert.equal(blocked.path.starts[0].reachable, false);
});

test("wrapped and exact muxes keep the selected lane, role and original port width in path projections", async () => {
  for (const type of ["WORD_MUX2", "\\$mux #(.WIDTH(2))"]) {
    const design = parseVerilog(`module top(input [1:0] a,b, input s, output [1:0] y);
      ${type} u(.A({a[0],a[1]}),.B({b[1],b[0]}),.S(s),.Y({y[1],y[0]})); endmodule`);
    const templates = buildModuleConnectivityTemplates(design);
    const good = await query(design, [port("a[0]"), port("s")], [port("y[1]")], { templates });
    assert.equal(good.path.status, "complete", JSON.stringify(good.path.boundaryDiagnostics));
    assert.ok(good.path.starts.every(row => row.reachable), type);
    const [leaf] = leaves(good);
    assert.equal(leaf.gateKind, "mux");
    const selector = leaf.portDescriptors.find(pin => pin.rawPin === "S");
    assert.equal(selector.role, "select");
    assert.equal(leaf.pinDirections[selector.pin].role, "select");
    assert.equal(leaf.pinDirections[selector.pin].source, templates.get("top").cellByInstance.get("u").pins
      .find(pin => pin.rawName === "S").directionSource);
    assert.equal(leaf.portDescriptors.find(pin => pin.rawPin === "A").actualWidth, 2);
    assert.equal((await query(design, [port("a[1]")], [port("y[1]")], { templates })).path.status, "no-path");
  }
});

test("split binary selectors reach each mux lane while mixed-width bitwise inputs lack a lane mapping", async () => {
  const design = parseVerilog(`module top(input [1:0] a,b,c,d, input s,t, output [1:0] y);
    CORE_MUX4 u(.D0(a),.D1(b),.D2(c),.D3(d),.S0(s),.S1(t),.Y(y)); endmodule`);
  const selected = await query(design, [port("s"), port("t")], [port("y")]);
  assert.equal(selected.path.status, "complete", JSON.stringify(selected.path.boundaryDiagnostics));
  assert.ok(selected.path.starts.every(row => row.reachable));
  assert.deepEqual(leaves(selected)[0].portDescriptors.filter(pin => pin.role === "select").map(pin => pin.pin), ["S0", "S1"]);
  for (const [second, status] of [["b", "complete"], ["b[0]", "partial"]]) {
    const design = parseVerilog(`module top(input [1:0] a,b, output [1:0] y);
      WORD_AND u(.A(a),.B(${second}),.Y(y)); endmodule`);
    const templates = buildModuleConnectivityTemplates(design);
    assert.equal(templates.get("top").cellByInstance.get("u").operatorInfo.interfaceStatus, "verified");
    const result = await query(design, [port("a")], [port("y")], { templates });
    assert.equal(result.path.status, status);
    assert.equal(result.path.starts[0].reachable, status === "complete");
  }
});

test("recognized or verified packed selectors and failed RTLIL widths cannot borrow two-way mux paths", async () => {
  for (const [type, status] of [["CORE_PMUX", "unknown"], ["\\$pmux #(.WIDTH(1),.S_WIDTH(1))", "verified"],
    ["\\$mux #(.WIDTH(2))", "mismatch"]]) {
    const design = parseVerilog(`module top(input a,b,s, output y);
      ${type} u(.A(a),.B(b),.S(s),.Y(y)); endmodule`);
    const templates = buildModuleConnectivityTemplates(design);
    const leaf = templates.get("top").cellByInstance.get("u");
    assert.equal(leaf.operatorInfo.interfaceStatus, status, type);
    const blocked = await query(design, [port("a"), port("s")], [port("y")], { templates });
    assert.equal(blocked.path.status, "partial", type);
    assert.ok(blocked.path.starts.every(row => !row.reachable));
    assert.ok(blocked.path.reasons.includes("unverified-leaf-dependency"), JSON.stringify(blocked.path.reasons));
    assert.ok(blocked.path.boundaryDiagnostics.some(issue => issue.objectRef?.localId === "u"));
    assert.deepEqual(blocked.visibleGraph.edges, []);
    const wired = await query(design, [pin("u", "Y", "top")], [], { templates });
    assert.equal(wired.path.status, "complete", type);
    assert.deepEqual(wired.path.ends.map(row => row.label), ["top/y"]);
  }
});

test("a vector conditional keeps separate data lanes and retains its scalar selector", async () => {
  const design = parseVerilog(`module top(input [1:0] a,b, input s, output [1:0] y);
    assign y[1:0] = s ? a[1:0] : b[1:0];
    endmodule`);
  const templates = buildModuleConnectivityTemplates(design);
  const good = await query(design, [port("a[0]"), port("s")], [port("y[0]")], { templates });
  assert.equal(good.path.status, "complete", JSON.stringify(good.path.boundaryDiagnostics));
  assert.equal(leaves(good).length, 1);
  assert.ok(good.path.starts.every(row => row.reachable));
  const wrong = await query(design, [port("a[1]")], [port("y[0]")]);
  assert.equal(wrong.path.status, "no-path");
});

test("cancellation during traversal preserves the original AbortError", async () => {
  const chain = Array.from({ length: 60 }, (_, index) =>
    `BUF_X1 buf${index}(.A(${index ? "n" + (index - 1) : "a"}),.Z(${index < 59 ? "n" + index : "y"}));`).join("\n");
  const design = parseVerilog(`module top(input a, output y); ${chain} endmodule`);
  const controller = new AbortController(), cancellation = new DOMException("Design switched", "AbortError");
  let yields = 0;
  await assert.rejects(query(design, [port("a")], [port("y")], {
    signal: controller.signal, yieldControl() {
      if (++yields === 2) controller.abort(cancellation);
      return Promise.resolve();
    }
  }), error => error === cancellation);
  assert.equal(yields, 2);
  assert.equal((await query(design, [port("a")], [port("y")])).path.status, "complete");
});

test("cancellation during template acquisition wins over a missing-root failure", async () => {
  const cancellation = new DOMException("Design switched during preparation", "AbortError");
  const design = { get modules() { assert.fail("Cancelled template fallback should not start"); } };
  for (const acquired of [new Map(), undefined]) {
    const controller = new AbortController();
    await assert.rejects(query(design, [port("a")], [port("y")], {
      signal: controller.signal,
      readTemplates() {
        controller.abort(cancellation);
        return acquired;
      }
    }), error => error === cancellation);
  }
});
