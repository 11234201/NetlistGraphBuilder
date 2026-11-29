import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export const sha256 = value => createHash("sha256").update(value).digest("hex");
export const hashJson = value => sha256(JSON.stringify(value));

export function verifyGeometry(model, geometry, viewStyle) {
  const used = new Set(model.edges.flatMap(edge => [edge.source, edge.target]));
  const expectedNodes = model.nodes.filter(node => node.kind !== "constant" || model.focused || used.has(node.id));
  const actualNodeIds = geometry.nodes.map(node => node.id), actualEdgeIds = geometry.edges.map(edge => edge.id);
  assert.equal(new Set(actualNodeIds).size, actualNodeIds.length, "Duplicate geometry node IDs");
  assert.equal(new Set(actualEdgeIds).size, actualEdgeIds.length, "Duplicate geometry edge IDs");
  assert.deepEqual([...actualNodeIds].sort(), expectedNodes.map(node => node.id).sort(), "Node identity mismatch");
  assert.deepEqual([...actualEdgeIds].sort(), model.edges.map(edge => edge.id).sort(), "Edge identity mismatch");
  const positions = new Map(geometry.nodes.map(node => [node.id, node]));
  const connections = new Map(geometry.edges.map(edge => [edge.id, edge]));
  const ranks = new Map();
  for (const node of expectedNodes) {
    const positioned = positions.get(node.id);
    assert.ok([positioned.x, positioned.y, positioned.width, positioned.height, positioned.center.x, positioned.center.y].every(Number.isFinite), "Non-finite geometry");
    assert.ok(positioned.width > 0 && positioned.height > 0 && positioned.shapes.length, "Missing node shape");
    assert.deepEqual(positioned.labels.map(label => label.text), String(node.label).split(/[\r\n]/).filter(Boolean), "Label text mismatch");
    if (viewStyle !== "standard") continue;
    const rank = node.kind === "po" ? "output" : String((node.level || 0) + Number(node.boundaryDirection === "out"));
    if (ranks.has(rank)) assert.ok(Math.abs(ranks.get(rank) - positioned.center.y) < 0.001, `Inconsistent rank ${rank}`);
    else ranks.set(rank, positioned.center.y);
  }
  for (const edge of model.edges) {
    const positioned = connections.get(edge.id);
    assert.equal(positioned.source, edge.source, "Wrong edge source");
    assert.equal(positioned.target, edge.target, "Wrong edge target");
    assert.ok(positioned.paths.length && positioned.arrows.length, "Missing curve or arrow");
    assert.ok(positions.get(edge.source).center.y > positions.get(edge.target).center.y, "Signal must flow bottom to top");
  }
  return { identities: true, connections: true, labels: true, arrows: true, bottomToTop: true, standardRanks: viewStyle === "standard" ? true : "not-applicable" };
}

export function summarizeGeometry(model, geometry) {
  // Bounds overlaps are a conservative screening metric, not a curve/shape
  // collision proof. Sweep in x keeps distant nodes out of the candidate set.
  let boundingBoxOverlaps = 0;
  const active = [];
  for (const node of [...geometry.nodes].sort((a, b) => a.x - b.x || a.id.localeCompare(b.id))) {
    for (let i = active.length - 1; i >= 0; i--) if (active[i].x + active[i].width <= node.x + 0.001) active.splice(i, 1);
    for (const other of active) if (Math.min(node.y + node.height, other.y + other.height) > Math.max(node.y, other.y) + 0.001) boundingBoxOverlaps++;
    active.push(node);
  }
  const splineSegments = geometry.edges.reduce((sum, edge) => sum + edge.paths.reduce((n, path) => n + (path.match(/\bC|C(?=[-\d])/g)?.length || 0), 0), 0);
  return { nodes: geometry.nodes.length, edges: geometry.edges.length, invertedEdges: model.edges.filter(edge => edge.inverted).length,
    bounds: geometry.bounds, area: geometry.bounds.width * geometry.bounds.height,
    aspectRatio: geometry.bounds.width / geometry.bounds.height, splineSegments, boundingBoxOverlaps,
    crossingCount: null, curveNodeCollisionCount: null, qualityScope: "Identity/direction/rank checks and node-box screening; curve crossings, obstacles and readability require visual review or a future evaluator." };
}

export function verifyScene(model, scene) {
  const expected = new Map(model.edges.map(edge => [edge.id, edge]));
  const seen = new Set();
  let count = 0;
  for (let start = 0; start < scene.edgeCount; start += 100) {
    for (const primitive of scene.readEdges(start, Math.min(start + 100, scene.edgeCount))) {
      const edge = expected.get(primitive.attributes["data-aig-edge"]);
      assert.ok(edge, "Scene contains an unknown edge");
      assert.ok(!seen.has(edge.id), "Scene contains a duplicate edge");
      seen.add(edge.id);
      assert.equal(primitive.attributes["aria-label"], `${edge.source} to ${edge.target}, slot ${edge.slot}, ${edge.inverted ? "inverted" : "positive"}`, "Scene lost polarity or target slot");
      const paths = primitive.children.filter(child => child.attributes?.class === "aig-edge-path");
      assert.ok(paths.length, "Scene must include a visible curve");
      for (const path of paths) assert.equal(path.attributes["stroke-dasharray"], edge.inverted ? "5 4" : null, "Scene lost inversion styling");
      assert.ok(primitive.children.some(child => child.attributes?.class === "aig-edge-hit"), "Scene lost edge hit area");
      count++;
    }
  }
  assert.equal(count, model.edges.length, "Scene omitted logical edges");
  assert.deepEqual([...seen].sort(), [...expected.keys()].sort(), "Scene edge identity mismatch");
  return { scenePolarity: true, sceneSlots: true, sceneHitAreas: true };
}

export function sampleSummary(samples) {
  assert.ok(samples.length > 0 && samples.every(Number.isFinite), "Finite timing samples required");
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return { count: samples.length, median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    min: sorted[0], max: sorted.at(-1), p95: sorted[Math.ceil(sorted.length * 0.95) - 1], samples };
}
