import test from "node:test";
import assert from "node:assert/strict";
import { analyzeFocusedNeighborhood } from "../../src/analysis/graphCone.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigQuery } from "../../src/domains/aig/aig_query.js";
import { queryAigView } from "../../src/domains/aig/aig_view_query.js";
import { aigPathIndex } from "../../src/domains/aig/show_path.js";

test("switching sparse AIG roots and Show Path scopes reads only indexed objects after warmup", () => {
  const gates = Array.from({ length: 600 }, (_, i) => "g" + i);
  const imported = importAigSource([".model wide", ".inputs a b", ".outputs " + gates.join(" "),
    ...gates.map(id => ".names a b " + id + "\n11 1"), ".end"].join("\n"));
  let reads = 0;
  const counted = array => new Proxy(array, {
    get(target, key) {
      if (/^\d+$/.test(String(key))) reads++;
      return Reflect.get(target, key);
    }
  });
  const { analysis } = imported;
  const model = { ...imported.model, nodes: counted(imported.model.nodes), edges: counted(imported.model.edges) };
  const document = { model: { model, analysis } };
  const full = createAigQuery(model, analysis);
  aigPathIndex(model);
  reads = 0;
  for (const end of ["po0", "po17", "po599"]) {
    const edge = full.incomingEdges(end)[0], start = edge.source;
    const focus = { viewMode: "focused", rootNodeIds: [end], faninDepth: 1, fanoutDepth: 1 };
    const showPath = { enabled: true, starts: [start], ends: [end] };
    const views = [queryAigView(document, focus), queryAigView(document, { showPath }),
      queryAigView(document, { ...focus, rootNodeIds: [end, "po2"], showPath })];
    for (const view of views) {
      assert.deepEqual([...view.visibleNodeIds], [start, end]);
      assert.deepEqual([...view.visibleEdgeIds], [edge.id]);
      const reason = view.path ? "path" : "depth";
      const cuts = view.model.nodes.filter(node => node.kind === "boundary");
      assert.deepEqual(cuts.map(node => node.cutReason), [reason, reason]);
      assert.equal(view.analysis.fanout, analysis.fanout);
      assert.deepEqual(view.analysis.criticalNodes, [start, end].filter(id => full.criticalNodes.has(id)));
    }
    assert.deepEqual(views[2].outsideRoots, ["po2"]);
    assert.throws(() => queryAigView(document, { ...focus, showPath: { ...showPath, ends: ["missing"] } }),
      { code: "show-path.stale-endpoint" });
    assert.deepEqual(queryAigView(document, focus), views[0]);
  }
  assert.equal(reads, 0, "switching roots must not rescan the source node or edge arrays");
});

test("indexed AIG neighborhoods preserve traversal, cut edges and budgets including opposite parallel inputs", () => {
  const { model, analysis } = importAigSource([
    ".model cuts", ".inputs a b", ".outputs x y z", ".names a a x", "01 1",
    ".names a b y", "11 1", ".names x y z", "10 1", ".end"
  ].join("\n"));
  const neighborhoodIndex = createAigQuery(model, analysis);
  const graph = { nodes: [...model.nodes].reverse(), edges: [...model.edges].reverse() };
  // Indexed results use traversal order, while the unindexed reader returns source array order.
  const ordered = result => ({ ...result, nodeIds: [...result.nodeIds].sort(), edgeIds: [...result.edgeIds].sort() });
  const comparable = result => ({ ...ordered(result), fanin: ordered(result.fanin), fanout: ordered(result.fanout),
    cutEdges: [...result.cutEdges].sort((a, b) => a.id.localeCompare(b.id)) });
  for (const rootNodeIds of [["po2"], ["n1"], ["po1", "n1", "po2"]]) {
    for (const maximumVisibleNodes of [2, 5, Infinity]) {
      const options = { rootNodeIds, maximumVisibleNodes, faninDepth: 2, fanoutDepth: 2, maximumFrontier: 2 };
      const expected = analyzeFocusedNeighborhood(graph, null, options);
      const indexed = analyzeFocusedNeighborhood(graph, null, { ...options, neighborhoodIndex });
      assert.deepEqual(comparable(indexed), comparable(expected));
    }
  }
});
