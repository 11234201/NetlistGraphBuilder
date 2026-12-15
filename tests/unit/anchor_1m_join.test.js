import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

// Each run gets a fresh module cache, including the nested positioned router.
async function exercise(enabled) {
  const { default: assert } = await import("node:assert/strict");
  const { registerHooks } = await import("node:module");
  const { createHash } = await import("node:crypto");
  const { createDetails, instrumentDetails } = await import("./tools/anchor_1m_details.mjs");
  const details = globalThis.__anchor1mDetails = createDetails();
  const hooks = enabled && registerHooks({ load(url, context, next) {
    const module = next(url, context);
    if (!url.endsWith(".js") || !url.includes("/src/")) return module;
    return { ...module, source: instrumentDetails(url, String(module.source).replaceAll("\r\n", "\n")) };
  } });
  const { routedLegacyJoinCollection, routedLegacyJoinFixture } = await import("./tests/helpers/legacy_join_fixture.js");
  const { obstructedJoinFixture } = await import("./tests/helpers/join_translation_fixture.js");
  const { checkJoin } = await import("./tools/anchor_1m_local_route.mjs");
  const { placeNetlistBusJoins } = await import("./src/domains/netlist/netlist_bus_adapter_placement.js");
  const { applyPositionedOverrides } = await import("./src/layout/positionedRouting.js");
  const { buildWireRoutes } = await import("./src/layout/wireRoutes.js");
  const { finalizeLayoutGraph } = await import("./src/layout/layoutValidator.js");
  if (hooks) hooks.deregister();

  const digest = createHash("sha256");
  const legacy = { initial: true, legacyJoinPlacement: true };
  const zero = { candidates: 0, selected: 0, incidentRejected: 0, invalidated: 0, budgetRejected: 0,
    declinedEdges: 0, routeCalls: 0, adopted: 0, fallback: 0, unchanged: 0,
    reusedEdges: 0, qualityRejected: 0, retainedBatch: 0 };
  function run(graph, options, expected) {
    details.reset();
    assert.deepEqual(details.snapshot(), {});
    const before = structuredClone(graph);
    const result = placeNetlistBusJoins(graph, options);
    assert.deepEqual(graph, before);
    assert.equal(result === graph, expected.unchanged === 1);
    assert.equal(result.layoutStatus, "routed");
    const row = details.snapshot().join;
    if (enabled) {
      checkJoin(row);
      for (const [key, count] of Object.entries({ calls: 1, ...zero, ...expected })) {
        assert.equal(row[key], count, key);
      }
    } else assert.equal(row, undefined);
    digest.update(JSON.stringify(result) + "\n");
    return result;
  }

  // The legacy camera excludes the first Join. The next 21 each cost three
  // edges, leaving exactly one slot. Tail sizes include their own trunks.
  function collection(tail = [], duplicate = false) {
    const graph = routedLegacyJoinCollection(22 + tail.length);
    for (const [index, cost] of tail.entries()) {
      const id = (22 + index) + ":join";
      const join = graph.nodes.find(node => node.id === id);
      const removed = join.busAdapter.taps.splice(cost - 1).map(tap => tap.pin);
      graph.edges = graph.edges.filter(edge => edge.target !== id || !removed.includes(edge.targetPin));
      join.ports = join.ports.filter(port => !removed.includes(port.pin));
    }
    if (duplicate) {
      // Another logical branch on the same physical tap adds no adapter pin.
      const tap = graph.edges.find(edge => edge.id === "01:join:tap0");
      graph.edges.push({ ...tap, id: "extra-branch" });
    }
    graph.wireRoutes = buildWireRoutes(graph.edges, { measuredRoutes: true });
    const routed = finalizeLayoutGraph(graph);
    assert.equal(routed.layoutStatus, "routed");
    return routed;
  }

  run(collection(), legacy, { candidates: 22, selected: 21, invalidated: 63, routeCalls: 63, adopted: 1 });
  run(collection([1]), legacy, { candidates: 23, selected: 22, invalidated: 64, routeCalls: 64, adopted: 1 });
  run(collection([2]), legacy, { candidates: 23, selected: 21, incidentRejected: 1,
    invalidated: 63, routeCalls: 63, adopted: 1 });
  const skipped = collection([2, 1]);
  const result = run(skipped, legacy, { candidates: 24, selected: 22, incidentRejected: 1,
    invalidated: 64, routeCalls: 64, adopted: 1 });
  const position = (graph, id) => {
    const { x, y } = graph.nodes.find(node => node.id === id);
    return [x, y];
  };
  assert.deepEqual(position(result, "22:join"), position(skipped, "22:join"));
  assert.notDeepEqual(position(result, "23:join"), position(skipped, "23:join"));

  run(collection([1], true), legacy, { candidates: 23, selected: 22, invalidated: 65,
    budgetRejected: 1, declinedEdges: 65, fallback: 1, unchanged: 1, discardedCalls: 0, positioned: 2 });
  // Replay a stale endpoint. Invalidation finds all three edges, but the
  // router skips the missing source and final validation rejects the batch.
  const stale = routedLegacyJoinFixture();
  stale.nodes = stale.nodes.filter(node => node.id !== "a");
  run(stale, { initial: true }, { candidates: 1, selected: 1, invalidated: 3, routeCalls: 2,
    fallback: 1, unchanged: 1, discardedCalls: 2, positioned: 2, missingEndpoints: 1 });

  const source = routedLegacyJoinFixture(), before = structuredClone(source);
  details.reset();
  const reason = new DOMException("cancel Join", "AbortError");
  assert.throws(() => placeNetlistBusJoins(source, { initial: true, signal: AbortSignal.abort(reason) }),
    error => error === reason);
  const cancelled = details.snapshot().join;
  for (const key of ["adopted", "fallback", "unchanged", "routeCalls"]) assert.equal(cancelled?.[key] ?? 0, 0);
  applyPositionedOverrides(source, { nodePositions: new Map([["a", { x: -40, y: 20 }]]) });
  assert.deepEqual(details.snapshot().join, cancelled);
  assert.deepEqual(source, before);
  run(source, legacy, { candidates: 1, unchanged: 1 });
  run(source, { initial: true }, { candidates: 1, selected: 1, invalidated: 3, routeCalls: 3, adopted: 1 });
  run(obstructedJoinFixture(30), { initial: true }, { candidates: 1, selected: 1, invalidated: 3,
    routeCalls: 3, discardedCalls: 3, qualityRejected: 1, fallback: 1, unchanged: 1 });
  run(obstructedJoinFixture(30, 2), { initial: true }, { candidates: 2, selected: 2, invalidated: 6,
    routeCalls: 3, discardedCalls: 3, reusedEdges: 3, qualityRejected: 1, retainedBatch: 1, adopted: 1 });
  console.log(digest.digest("hex"));
}

test("1M Join probes distinguish the two budgets, skipped endpoints, fallback and cancellation", () => {
  function run(enabled) {
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval",
      "await (" + exercise + ")(" + enabled + ")"], { encoding: "utf8", timeout: 30000 });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    assert.match(child.stdout.trim(), /^[0-9a-f]{64}$/);
    return child.stdout.trim();
  }
  assert.equal(run(true), run(false));
});
