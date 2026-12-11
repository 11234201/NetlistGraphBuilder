import assert from "node:assert/strict";
import test from "node:test";
import { RouteSegmentIndex } from "../../src/layout/spatialIndex.js";
import { placeWireLabels, placeWireLabelsIncremental } from "../../src/layout/wireLabelPlacement.js";
import { createWorkspaceRenderController } from "../../src/app/workspace_render_controller.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildWorkspaceGraph, applyWorkspaceGraphTransforms } from "../../src/domains/netlist/netlist_graph_projection.js";
import { projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { createMultibitRouteScaleSource } from "../helpers/multibit_route_scale.js";

const segmentCount = 150_000; // Exceeds V8's ordinary function-argument limit.

function createSegment(index) {
  const x = (index % 1000) * 16 - 8000, y = Math.floor(index / 1000) * 16 - 1200;
  return Object.freeze({ netGroupKey: `net:${index}`, start: { x, y },
    end: { x: x + (index % 2 ? 0 : 4), y: y + (index % 2 ? 4 : 0) } });
}

test("large route indexes construct, rebuild and compact without expanding arguments", () => {
  const segments = Array.from({ length: segmentCount }, (_, index) => createSegment(index));
  segments.push(segments[0]);
  const index = new RouteSegmentIndex(segments);
  assert.equal(index.length, segments.length);
  assert.equal(index.metrics.duplicateInsertions, 1);
  const checkQueries = () => {
    for (const position of [0, 1, 8192, segmentCount - 1]) {
      const segment = segments[position];
      const x = (segment.start.x + segment.end.x) / 2, y = (segment.start.y + segment.end.y) / 2;
      assert.deepEqual(index.queryBox({ left: x, right: x, top: y, bottom: y }),
        position === 0 ? [segment, segment] : [segment]);
    }
  };
  checkQueries();
  assert.equal(index.rebuild(segments.toReversed()), segments.length);
  assert.equal(index.items[1], segments.at(-2));
  assert.equal(index.metrics.duplicateInsertions, 2);
  checkQueries();
  assert.equal(index.compact(), segments.length);
  checkQueries();

  const before = index.items;
  const invalid = [...segments, { start: { x: NaN, y: 0 }, end: { x: 4, y: 0 } }];
  assert.throws(() => index.rebuild(invalid), error => error instanceof RangeError &&
    error.code === "geometry.spatial-index-invalid" && /spatialIndex\.js/.test(error.stack));
  assert.equal(index.items, before, "failed rebuilding retains the valid index");
  checkQueries();
});

for (const connectionMode of ["bus", "bits"]) test(`2000 multi-bit cells retain full and incremental route indexing; mode=${connectionMode}`, () => {
  const module = parseVerilog(createMultibitRouteScaleSource()).modules[0];
  assert.equal(module.cells.length, 2000);
  assert.equal(module.nets.length, 2001);
  const full = buildWorkspaceGraph(module, { connectionMode });
  const visible = applyWorkspaceGraphTransforms(full, { useFanoutHubs: false });
  const graph = connectionMode === "bus" ? projectNetlistBuses(visible, full) : visible;
  assert.ok(graph.edges.some(edge => edge.busWidth === 40), "wide connections survive the detail budget");
  if (connectionMode === "bus") {
    assert.ok(graph.busProjection);
    assert.ok(graph.nodes.some(node => node.gateKind === "split"));
    assert.ok(graph.nodes.some(node => node.gateKind === "join" && node.busAdapter));
  } else {
    assert.equal(graph.busProjection, undefined);
    assert.equal(graph.nodes.some(node => node.busAdapter), false);
  }
  // Use short orthogonal paths at the provider-output boundary. Real vector
  // projection supplies all endpoint identities and additional Split/Join edges.
  // Keep the path size fixed so a loss of projected edges cannot be hidden by
  // synthesizing longer paths to compensate.
  const segmentsPerEdge = 10;
  const edges = graph.edges.map((edge, index) => {
    const x = (index % 100) * 320 - 16000, y = Math.floor(index / 100) * 320 - 3200;
    return Object.freeze({ ...edge, showLabel: false,
      points: Array.from({ length: segmentsPerEdge + 1 }, (_, pointIndex) => ({
        x: x + Math.ceil(pointIndex / 2) * 4, y: y + Math.floor(pointIndex / 2) * 4
      })) });
  });
  assert.ok(edges.reduce((total, edge) => total + edge.points.length - 1, 0) >= segmentCount);
  const placed = placeWireLabels(edges, []);
  assert.deepEqual(placed, edges);
  const incremental = placeWireLabelsIncremental(edges, [], {
    previousEdges: placed, affectedEdgeIds: new Set([edges.at(-1).id])
  });
  const presentation = edges => edges.map(({ id, points, showLabel }) => ({ id, points, showLabel }));
  assert.deepEqual(presentation(incremental), presentation(placed));
  for (const position of [0, edges.length - 1]) assert.equal(incremental[position].points, edges[position].points);
});

for (const compare of [false, true]) test(`index errors retain layout context and original stack; compare=${compare}`, () => {
  let failure;
  try { new RouteSegmentIndex([{ start: { x: NaN, y: 0 }, end: { x: 4, y: 0 } }]); }
  catch (error) { failure = error; }
  assert.ok(failure instanceof RangeError);
  const log = createProcessLog(), graph = { nodes: [], edges: [] };
  const state = { layoutProviderId: "elk-layered", graph,
    document: { documentId: "document:active", sourceRevision: 7 }, currentModule: { name: "top" },
    compare: { active: compare, leftModuleName: "left", rightModuleName: "right" } };
  let reported;
  const renderer = createWorkspaceRenderController({ state, elements: {}, services: {
    setStatus() {}, logProcess: (level, phase, message, details) => log.append({ level, phase, message, details })
  } });
  renderer.handleLayoutFailure(failure, { requestId: 31, onFailed: error => { reported = error; } });
  assert.equal(reported, failure);
  assert.equal(state.graph, graph);
  const [entry] = log.entries();
  assert.equal(log.size, 1);
  assert.equal(entry.details.operation, "layout.provider");
  assert.equal(entry.details.code, "layout.provider-failed");
  assert.equal(entry.details.provider, "elk-layered");
  assert.equal(entry.details.documentId, "document:active");
  assert.equal(entry.details.documentRevision, 7);
  assert.equal(entry.details.requestId, 31);
  assert.equal(entry.details.view, compare ? "compare" : "single");
  assert.equal(entry.details.error.stack, failure.stack);
  assert.equal(entry.details.error.code, "geometry.spatial-index-invalid");
  assert.deepEqual(entry.details.error.diagnostic, failure.diagnostic);
  assert.deepEqual(JSON.parse(log.toJsonLines()), entry);
  renderer.handleLayoutFailure(failure, { signal: AbortSignal.abort() });
  assert.equal(log.size, 1, "cancelled work does not emit a layout error");
});
