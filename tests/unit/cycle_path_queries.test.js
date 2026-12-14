import test from "node:test";
import assert from "node:assert/strict";
import { analyzeGraphCone, analyzeFocusedNeighborhood } from "../../src/analysis/graphCone.js";
import { queryCrossHierarchyPath } from "../../src/domains/netlist/cross_hierarchy_path.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

test("a large feedback ring visits each node once and reports depth without spreading the cone", () => {
  const size = 150_000;
  const nodes = Array.from({ length: size }, (_, id) => ({ id }));
  const edges = nodes.map(({ id }) => ({ id, source: id, target: (id + 1) % size }));
  const graph = { nodes, edges };
  const cone = analyzeGraphCone(graph, 0);
  assert.equal(cone.maxDepthReached, size - 1);
  assert.equal(cone.depthByNode.get(0), 0);
  assert.equal(cone.edgeIds.length, size);
  assert.equal(cone.truncated, false);
  const focused = analyzeFocusedNeighborhood(graph, 0, { faninDepth: 2, fanoutDepth: 1 });
  assert.deepEqual(focused.nodeIds, [0, 1, size - 2, size - 1]);
  assert.equal(focused.fanin.maxDepthReached, 2);
  assert.equal(focused.fanout.maxDepthReached, 1);
  assert.equal(focused.cutEdges.length, 2);
});

const port = localId => ({ documentId: "design", unitId: "top", kind: "port", localId });
const query = { documentId: "design", rootModuleName: "top", starts: [port("a")], ends: [port("y")] };

test("a proven cross-hierarchy combinational cycle only reports truncation when clipped", async () => {
  const design = parseVerilog(`
    module leaf(input a, output y); wire n0,n1;
      OR2_X1 merge(.A1(a),.A2(n1),.ZN(n0)); BUF_X1 gate0(.A(n0),.Z(n1)); assign y=n1;
    endmodule
    module top(input a, output y); leaf u(.a(a),.y(y)); endmodule`);
  const { path } = await queryCrossHierarchyPath(design, query);
  assert.equal(path.status, "partial");
  assert.deepEqual(path.reasons, ["combinational-cycle"]);
  assert.equal(path.code, "show-path.partial");
  assert.equal(path.boundaryDiagnostics[0].severity, "warning");
  assert.equal(path.boundaryDiagnostics[0].operation, "show-path.cross-hierarchy");
  assert.ok(path.starts[0].reachable && path.ends[0].reachable);
  const clipped = await queryCrossHierarchyPath(design, { ...query, limits: { maximumVisibleNodes: 1 } });
  assert.deepEqual(clipped.path.reasons, ["combinational-cycle", "visible-node-limit"]);
  assert.equal(clipped.path.code, "show-path.budget-truncated");
  assert.ok(clipped.path.starts[0].reachable && clipped.path.ends[0].reachable);
});
