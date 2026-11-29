import assert from "node:assert/strict";

// Independent diagnostic reconstruction from the captured native proper graph.
// No candidate layout, solver implementation or reference-derived coordinates
// are fed into the runtime/prototype through this module.
export function auditNativeProper(native, { maxWork = 3000000 } = {}) {
  assert.ok(Number.isSafeInteger(maxWork) && maxWork > 0);
  let work = 0;
  const tick = () => { if (++work > maxWork) {
    const error = new Error("Proper-graph audit work budget exceeded");
    error.code = "AIG_DOT_PROPER_AUDIT_BUDGET"; error.diagnostic = { work, maxWork }; throw error;
  } };
  assert.equal(native.schema, "aig-dot-native-oracle.v2");
  assert.equal(native.graphvizVersion, "16.1.0");
  assert.ok(["2", "3"].includes(native.oraclePhase));
  const graph = native.properGraph, positions = native.oraclePhase === "3";
  assert.equal(graph.capturePoint, "before-dotneato_postprocess");
  assert.equal(graph.captureCount, 1); assert.equal(graph.positionsValid, positions);
  for (const key of ["nodes", "edges", "ranks", "originalEdges"]) assert.ok(Array.isArray(graph[key]));
  assert.ok(graph.nodes.length <= 300000 && graph.edges.length <= 600000 && graph.originalEdges.length <= 600000);
  assert.ok(Number.isSafeInteger(graph.nodesep) && graph.nodesep >= 0);
  assert.ok(Number.isSafeInteger(graph.minRank) && Number.isSafeInteger(graph.maxRank) && graph.minRank >= 0 && graph.maxRank >= graph.minRank);
  const semantic = new Map(), slots = new Set(), outgoing = graph.nodes.map(() => []);
  const finite = value => assert.ok(Number.isFinite(value), "Non-finite native geometry");
  const count = value => assert.ok(Number.isSafeInteger(value) && value >= 0, "Invalid native count/index");
  const nodeWidths = new Map(), edgeWeights = new Map();
  let realNodes = 0, virtualNodes = 0;
  graph.nodes.forEach((node, index) => {
    tick(); assert.equal(node.index, index); count(node.rank); count(node.order); count(node.nodeType); count(node.weightClass);
    for (const key of ["leftWidth", "rightWidth", "heightPoints"]) { finite(node[key]); assert.ok(node[key] >= 0); }
    if (positions) { finite(node.position?.x); finite(node.position?.y); }
    else assert.ok(!Object.hasOwn(node, "position"), "Phase 2 coordinates must not be treated as placement");
    const slot = `${node.rank}:${node.order}`; assert.ok(!slots.has(slot), "Duplicate rank/order"); slots.add(slot);
    if (node.nodeType === 0) {
      assert.ok(typeof node.semanticId === "string" && node.semanticId && !semantic.has(node.semanticId));
      semantic.set(node.semanticId, node); realNodes++;
    } else { assert.equal(node.semanticId, null); virtualNodes++; }
    const key = `${node.nodeType}:${node.leftWidth}:${node.rightWidth}`;
    nodeWidths.set(key, (nodeWidths.get(key) || 0) + 1);
  });
  const covered = new Set(), separation = [];
  assert.equal(graph.ranks.length, graph.maxRank - graph.minRank + 1);
  graph.ranks.forEach((row, offset) => {
    tick(); assert.equal(row.rank, graph.minRank + offset); assert.ok(Array.isArray(row.nodes));
    row.nodes.forEach((index, order) => {
      tick(); count(index); const node = graph.nodes[index]; assert.ok(node && !covered.has(index));
      assert.equal(node.rank, row.rank); assert.equal(node.order, order); covered.add(index);
      if (order) {
        const left = graph.nodes[row.nodes[order - 1]];
        const minlen = Math.floor(left.rightWidth + node.leftWidth + graph.nodesep + 0.5);
        separation.push({ tail: left.index, head: index, minlen });
      }
    });
  });
  assert.equal(covered.size, graph.nodes.length, "Incomplete proper rank coverage");
  const originalIds = new Set();
  graph.originalEdges.forEach((edge, index) => {
    tick(); assert.equal(edge.index, index);
    assert.ok(typeof edge.id === "string" && edge.id && !originalIds.has(edge.id), "Invalid original edge identity"); originalIds.add(edge.id);
    assert.ok(typeof edge.source === "string" && typeof edge.target === "string");
    for (const key of ["weight", "count", "minlen"]) count(edge[key]);
    if (edge.firstFastEdge !== null) { count(edge.firstFastEdge); assert.ok(edge.firstFastEdge < graph.edges.length); }
  });
  let nonAdjacentSegments = 0, mergedSegments = 0, unmergedWeightMismatches = 0, weightedAbsolutePortSpan = 0, auxiliaryConstant = 0;
  graph.edges.forEach((edge, index) => {
    tick(); assert.equal(edge.index, index); count(edge.tail); count(edge.head);
    const tail = graph.nodes[edge.tail], head = graph.nodes[edge.head]; assert.ok(tail && head);
    for (const key of ["weight", "count", "xpenalty", "minlen", "edgeType"]) count(edge[key]);
    finite(edge.tailPortX); finite(edge.headPortX);
    if (edge.originalEdge !== null) { count(edge.originalEdge); assert.ok(edge.originalEdge < graph.originalEdges.length); }
    nonAdjacentSegments += Number(head.rank - tail.rank !== 1); mergedSegments += Number(edge.count > 1);
    edgeWeights.set(edge.weight, (edgeWeights.get(edge.weight) || 0) + 1); outgoing[edge.tail].push(index);
    const kind = node => node.nodeType === 1 ? 2 : node.weightClass <= 1 ? 1 : 0;
    const a = kind(tail), b = kind(head), factor = a === 0 || b === 0 ? 1 : a === 2 && b === 2 ? 4 : 2;
    if (edge.count === 1 && edge.originalEdge !== null) {
      unmergedWeightMismatches += Number(edge.weight !== graph.originalEdges[edge.originalEdge].weight * factor);
    }
    // make_edge_pairs first truncates the double port difference into int m0.
    const portDifference = Math.trunc(edge.headPortX - edge.tailPortX);
    assert.ok(Number.isSafeInteger(portDifference));
    auxiliaryConstant += edge.weight * (Math.abs(portDifference) + 2);
    if (positions) weightedAbsolutePortSpan += edge.weight * Math.abs(head.position.x - tail.position.x + portDifference);
  });
  let constraintViolationCount = 0, minimumSeparationSlack = null;
  const violations = [];
  if (positions) for (const edge of separation) {
    tick(); const slack = graph.nodes[edge.head].position.x - graph.nodes[edge.tail].position.x - edge.minlen;
    minimumSeparationSlack = minimumSeparationSlack === null ? slack : Math.min(minimumSeparationSlack, slack);
    if (slack < -1e-7) { constraintViolationCount++; if (violations.length < 12) violations.push({ ...edge, slack }); }
  }
  let unresolvedChains = 0, longEdges = 0, alignedInteriorLongEdges = 0, virtualInteriorSegments = 0, alignedVirtualInteriorSegments = 0;
  const chains = [];
  for (const original of graph.originalEdges) {
    tick(); let index = original.firstFastEdge, resolved = index !== null, previous = null, interior = [], segmentCount = 0;
    const target = semantic.get(original.target);
    if (!target) resolved = false;
    while (resolved) {
      tick(); const edge = graph.edges[index], tail = graph.nodes[edge.tail], head = graph.nodes[edge.head];
      if ((previous === null && tail.semanticId !== original.source) || (previous !== null && previous !== edge.tail) || head.rank !== tail.rank + 1 || head.rank > target.rank) { resolved = false; break; }
      segmentCount++;
      if (head.nodeType === 1) interior.push(head);
      if (head.index === target.index) break;
      if (head.nodeType !== 1 || outgoing[head.index].length !== 1) { resolved = false; break; }
      previous = head.index; index = outgoing[head.index][0];
    }
    if (!resolved) { unresolvedChains++; continue; }
    if (interior.length) longEdges++;
    let aligned = 0;
    if (positions) for (let i = 1; i < interior.length; i++) {
      tick(); virtualInteriorSegments++;
      if (interior[i].position.x === interior[i - 1].position.x) { aligned++; alignedVirtualInteriorSegments++; }
    }
    if (positions && interior.length > 1 && aligned === interior.length - 1) alignedInteriorLongEdges++;
    chains.push({ id: original.id, segments: segmentCount, virtualNodes: interior.length,
      alignedInteriorSegments: positions ? aligned : null });
  }
  finite(auxiliaryConstant); if (positions) finite(weightedAbsolutePortSpan);
  return { schema: "aig-dot-proper-audit.v1", oraclePhase: native.oraclePhase,
    summary: { properNodes: graph.nodes.length, realNodes, virtualNodes, properSegments: graph.edges.length,
      originalEdges: graph.originalEdges.length, separationConstraints: separation.length, nonAdjacentSegments,
      mergedSegments, unmergedWeightMismatches, unresolvedChains, longEdges,
      alignedInteriorLongEdges: positions ? alignedInteriorLongEdges : null,
      virtualInteriorSegments: positions ? virtualInteriorSegments : null,
      alignedVirtualInteriorSegments: positions ? alignedVirtualInteriorSegments : null },
    reconstructedObjective: { source: "Reconstructed no-cluster/no-flat position.c LR constraints and segment slack-pair objective; not a raw auxiliary graph capture",
      positionsValid: positions, weightedAbsolutePortSpan: positions ? weightedAbsolutePortSpan : null,
      auxiliaryConstant, minimumAuxiliaryWeightedLength: positions ? weightedAbsolutePortSpan + auxiliaryConstant : null,
      constraintViolationCount: positions ? constraintViolationCount : null, minimumSeparationSlack,
      unsupportedClusterOrLabelScope: graph.clusterCount !== 0 || graph.hasLabels !== 0 || nonAdjacentSegments !== 0,
      violations },
    nodeWidthDistribution: [...nodeWidths].sort((a, b) => a[0].localeCompare(b[0])).map(([typeAndWidths, count]) => ({ typeAndWidths, count })),
    segmentWeightDistribution: [...edgeWeights].sort((a, b) => a[0] - b[0]).map(([weight, count]) => ({ weight, count })),
    chains, work, maxWork,
    limitations: "Snapshot-local indexes do not establish cross-phase virtual identity. Equal native/WASM real nodes do not prove hidden virtual equality. Reconstructed objective is not visual quality, proof of optimality, or a native-vs-WASM speed comparison." };
}
