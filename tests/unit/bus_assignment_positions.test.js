import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createModuleConnectionResolver } from "../../src/netlist/connection_resolver.js";
import { getSignalConnectionQuery } from "../../src/netlist/signal_connection_query.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { queryNetlistView } from "../../src/domains/netlist/netlist_view_query.js";

const parse = text => parseVerilog(text).modules[0];
const build = (text, options) => buildWorkspaceGraph(parse(text), { connectionMode: "bus", showAliases: false, ...options });
const range = (signalId, left, right) => ({ signalId, left, right });

test("the implicit target and explicit target keep the same low operator slots after folding", () => {
  for (const [expression, targetWidth, resultWidth] of [["a+b", 4, 8], ["a+1", 8, 32]]) {
    const offset = resultWidth - targetWidth;
    for (const lhs of ["y", `y[${targetWidth - 1}:0]`]) {
      const text = `module t(input [7:0] a,b,output [${targetWidth - 1}:0] y); assign ${lhs}=${expression}; endmodule`;
      for (const connectionMode of ["bus", "bits"]) {
        const full = build(text, { connectionMode });
        const [alias] = full.signalConnections.aliases;
        assert.deepEqual([alias.sourcePosition, alias.discardedPrefix, alias.sourceWidth], [offset, offset, resultWidth]);
        const query = getSignalConnectionQuery(full);
        const result = query.queryDrivers(query.resolveRange("y"));
        assert.equal(result.partial, false);
        assert.deepEqual(result.matches.map(match => [match.source.left, match.source.right]), [[offset, resultWidth - 1]]);
        assert.deepEqual(result.matches[0].projections.map(item => item.pin),
          Array.from({ length: targetWidth }, (_, index) => `Y{${targetWidth - 1 - index}}`));
        assert.ok(full.aliases.every(item => item.assignmentId === alias.assignmentId && item.sourcePosition === offset + item.position));
        if (connectionMode === "bits") continue;
        const whole = queryNetlistView(full, { mode: "whole" }, { useFanoutHubs: false }).visibleGraph;
        const display = projectNetlistBuses(whole, full);
        const split = display.nodes.find(node => node.gateKind === "split");
        const branch = display.edges.find(edge => edge.source === split.id);
        assert.deepEqual([branch.sourceSequencePosition, branch.busWidth], [offset, targetWidth]);
        const unused = split.busAdapter.taps.filter(tap => tap.status === "unused");
        assert.deepEqual(unused.map(tap => [tap.sourceSequencePosition, tap.rangeLabel]), offset === 24 ?
          [[0, "[31:8]"]] : [[0, "[7]"], [1, "[6]"], [2, "[5]"], [3, "[4]"]]);
      }
      const compact = build(text, { maximumMaterializedBits: 0 });
      const slice = compact.nodes.find(node => node.signalFragment)?.signalFragment;
      assert.deepEqual([slice.left, slice.right, slice.sourcePositions.left, slice.sourcePositions.right],
        [targetWidth - 1, 0, offset, resultWidth - 1]);
      const query = getSignalConnectionQuery(compact);
      const [match] = query.queryDrivers(query.resolveRange("y")).matches;
      assert.deepEqual([match.source.left, match.source.right, match.proof.reason], [offset, resultWidth - 1, "partial-display-slot"]);
    }
  }
});

test("the shared resize plan maps ordered source positions on either side of zero without mutating IR", () => {
  for (const [input, output, source, target] of [
    ["0:7", "-4:-1", [4, 5, 6, 7], [-4, -3, -2, -1]],
    ["-1:-8", "17:14", [-5, -6, -7, -8], [17, 16, 15, 14]],
    ["15:8", "1:4", [11, 10, 9, 8], [1, 2, 3, 4]]
  ]) {
    const text = `module t(input [${input}] a, output [${output}] y); assign y=a; endmodule`;
    const module = parse(text), original = structuredClone(module), [assign] = module.assigns;
    const resolver = createModuleConnectionResolver(module);
    const plan = resolver.getAssignSequence(assign), lanes = resolver.getAssignEndpoints(assign);
    assert.strictEqual(resolver.getAssignSequence(assign), plan);
    assert.equal(resolver.hasTruncatedAssignRead("a"), true);
    assert.deepEqual(lanes.map(lane => lane.rhs.bitIndex), source);
    assert.deepEqual(lanes.map(lane => lane.lhs.bitIndex), target);
    assert.deepEqual(lanes.map(lane => lane.sourcePosition), [4, 5, 6, 7]);
    const [alias] = build(text, { maximumMaterializedBits: 0 }).aliases;
    assert.deepEqual(alias.lhsRange, range("y", target[0], target.at(-1)));
    assert.deepEqual(alias.rhsRange, range("a", source[0], source.at(-1)));
    assert.deepEqual(module, original);
  }
});

test("extension provenance is directional and separate from the equivalent low lanes", () => {
  for (const maximumMaterializedBits of [0, 16, 23, 24, 4096]) {
    for (const [declaration, expression, width, extension] of [
      ["[3:0]", "a", 4, "fill"], ["signed [0:3]", "a", 4, "sign"],
      ["signed [0:6]", "a", 7, "sign"], ["[3:0]", "a==b", 1, "fill"]
    ]) {
      const text = `module t(input ${declaration} a,b, output [7:0] y); assign y=${expression}; endmodule`;
      const graph = build(text, { maximumMaterializedBits });
      assert.ok(!graph.nodes.some(node => node.kind === "implicit"));
      const { aliases, wiring } = graph.signalConnections;
      assert.deepEqual(aliases.map(alias => alias.lhs), [range("y", width - 1, 0)]);
      assert.deepEqual(wiring.map(segment => segment.lhs), [range("y", 7, width)]);
      assert.equal(wiring[0].extension, extension);
      assert.ok(graph.aliases.some(alias => alias.extension === extension && alias.equivalent === false));
      assert.ok(graph.aliases.filter(alias => alias.equivalent !== false).every(alias => alias.lhsRange.left < width));
      const query = getSignalConnectionQuery(graph);
      const [high] = query.queryDrivers(range("y", 7, width)).matches;
      if (extension === "fill") {
        assert.deepEqual(high.proof.fill, { digits: "0", width: 8 - width });
      } else {
        if (width < 7) {
          assert.deepEqual(high.proof.repeatSource, range("a", 0, 0));
          assert.deepEqual(high.proof.repeat, { count: 8 - width, width: 1 });
        }
        const [bit] = query.queryDrivers(range("y", 7, 7)).matches;
        assert.equal(bit.endpoint.rawPin, "a");
        assert.equal(bit.source.left, 0);
      }
    }
  }
});

test("a truncated copy retains its source driver without making a replicated lane equivalent", () => {
  for (const maximumMaterializedBits of [0, 4096]) {
    const graph = build("module t(input [3:0] a, output [3:0] y); assign y={2{a}}; endmodule", { maximumMaterializedBits });
    const { wiring, aliases } = graph.signalConnections;
    assert.equal(aliases.length, 0);
    assert.equal(wiring.length, 1);
    assert.deepEqual([wiring[0].repeated, wiring[0].sourcePosition, wiring[0].sourceWidth], [true, 4, 8]);
    assert.ok(graph.aliases.length && graph.aliases.every(alias => alias.equivalent === false));
    const result = getSignalConnectionQuery(graph).queryDrivers(range("y", 3, 0));
    assert.ok(result.matches.length && result.matches.every(match => match.endpoint.rawPin === "a"));
  }
});

test("a compact sign extension can straddle two targets without dropping either high segment", () => {
  const graph = build("module t(input signed [3:0] a,output [1:0] x,output [5:0] y); assign {x,y}=a; endmodule",
    { maximumMaterializedBits: 0 });
  assert.ok(graph.diagnostics.every(item => item.code === "vector-width-limit"));
  const repeated = graph.aliases.filter(alias => alias.extension === "sign" && alias.equivalent === false);
  assert.deepEqual(repeated.map(alias => [alias.lhs, alias.rhs, alias.position]), [["x", "a[3]", 0], ["y[5:4]", "a[3]", 2]]);
  for (const target of [range("x", 1, 0), range("y", 5, 4)]) {
    const [match] = getSignalConnectionQuery(graph).queryDrivers(target).matches;
    assert.deepEqual(match.proof.repeatSource, range("a", 3, 3));
    assert.deepEqual(match.proof.repeat, { count: 2, width: 1 });
  }
});

test("a narrow consumer keeps original read evidence for the entire partially driven output", () => {
  const graph = build("module t(input [3:0] a,output [7:0] x,output [3:0] y); assign x[3:0]=a; assign y=x; endmodule");
  assert.ok(!graph.partialOutputLoads?.some(record => record.signalId === "x"));
  const { visibleGraph } = queryNetlistView(graph, { mode: "whole" }, { useFanoutHubs: false });
  assert.equal(visibleGraph.nodes.filter(node => node.kind === "output" && node.ref.parentName === "x").length, 8);
});

test("a converted bus and an unrelated whole bus retain independent folded ranges", () => {
  for (const connectionMode of ["bus", "bits"]) for (const rhs of ["a", "a[3:0]"]) {
    const text = `module t(input [7:0] a,b,output [3:0] y,output [7:0] z); assign y=${rhs}; assign z=b; endmodule`;
    const graph = build(text, { connectionMode });
    const narrow = graph.aliases.filter(alias => alias.lhsRange?.signalId === "y");
    const other = graph.aliases.filter(alias => alias.lhsRange?.signalId === "z");
    assert.deepEqual(narrow.map(alias => alias.rhsRange.left), [3, 2, 1, 0]);
    assert.equal(other.reduce((total, alias) => total + Math.abs(alias.rhsRange.left - alias.rhsRange.right) + 1, 0), 8);
    assert.ok(other.every(alias => alias.rhsRange.signalId === "b"));
    assert.ok(!build(text, { connectionMode, showAliases: true }).aliases?.length);
  }
});

test("zero detail keeps very wide truncation and extension bounded, with scoped budget evidence", () => {
  for (const [from, to] of [[65537, 65536], [65536, 65537], [4, 65537], [65537, 4], [65537, 65537]]) {
    const text = `module t(input [${from - 1}:0] a, output [${to - 1}:0] y); assign y=a; endmodule`;
    const module = parse(text), resolver = createModuleConnectionResolver(module, { maximumMaterializedBits: 0 });
    const endpoints = resolver.getAssignEndpoints(module.assigns[0]);
    assert.equal(endpoints.length, Number(from < to) + 1);
    assert.ok(endpoints.every(lane => !lane.unresolved && lane.sourceWidth === from));
    assert.equal(endpoints.at(-1).sourcePosition, Math.max(0, from - to));
    for (const port of module.ports) resolver.getPortEndpoints(port);
    assert.equal(resolver.materializedBits, 0);
    if (from !== to) assert.ok(resolver.diagnostics.some(item => item.reason === "bit-detail-budget" &&
      item.operation === "netlist.connections.resolve" && item.moduleName === "t" && item.span.line && item.partial));
    const graph = build(text, { maximumMaterializedBits: 0 });
    assert.ok(graph.nodes.length <= 5 && !graph.nodes.some(node => node.kind === "implicit"));
    assert.equal(graph.signalConnections.aliases[0].rhs.left, Math.min(from, to) - 1);
  }
});

test("assignment identities distinguish duplicate text and escaped colon or lane suffixes independently of source order", () => {
  const statements = [String.raw`assign \p:q =r;`, String.raw`assign p=\q:r ;`, "assign y=a;", "assign y=a;",
    String.raw`assign y=\a:lane:0 ;`];
  const text = order => String.raw`module t(input r, \q:r , a, \a:lane:0 , output \p:q , p, output [1:0] y);
      ${order.join("\n")} endmodule`;
  const results = [statements, statements.toReversed()].map(order => {
    const graph = build(text(order), { showAliases: true });
    const nodes = graph.nodes.filter(node => node.kind === "assign");
    assert.equal(nodes.length, 8);
    assert.equal(new Set(nodes.map(node => node.sourceAssignId)).size, 5);
    const records = [...graph.signalConnections.aliases, ...graph.signalConnections.wiring];
    assert.equal(new Set(records.map(record => record.id)).size, 8);
    assert.ok(records.every(record => nodes.some(node => node.sourceAssignId === record.assignmentId)));
    return records.map(record => record.id).sort();
  });
  assert.deepEqual(results[0], results[1]);
});
