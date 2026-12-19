import test from "node:test";
import assert from "node:assert/strict";
import { projectForeignTerminalJoins, projectNetlistBuses } from "../../src/domains/netlist/netlist_bus_projection.js";
import { connectionKey } from "../../src/netlist/connection_key.js";
import { createModuleConnectionResolver } from "../../src/netlist/connection_resolver.js";
import { createSignalConnectionQuery } from "../../src/netlist/signal_connection_query.js";
import { createSignalIntervalIndex } from "../../src/netlist/signal_interval_index.js";

const escaped = "\\x\0|/,\":#-";
const terminals = [["a|b", "c"], ["a", "b|c"]];

test("connection tuples preserve JSON array equality across delimiters, types and missing fields", () => {
  const fields = ["", "0", "0:", "#0:", "-", "a", "a|b", "b|c", "c", escaped, "\ud800", "💡",
    undefined, null, NaN, Infinity, 0, -0, -1, Number.MAX_SAFE_INTEGER];
  const actual = new Map(), expected = new Map();
  for (const a of fields) for (const b of fields) {
    const json = JSON.stringify([a, b]), key = connectionKey(a, b);
    if (actual.has(key)) assert.equal(actual.get(key), json);
    if (expected.has(json)) assert.equal(expected.get(json), key);
    actual.set(key, json);
    expected.set(json, key);
  }
});

test("five-field bus buckets keep escaped source terminals separate and preserve wire IDs", () => {
  const edges = terminals.flatMap(([source, sourcePin], i) => [0, 1].map(bit => ({
    id: "edge" + (i * 2 + bit), source, sourcePin, target: "sink", targetPin: escaped,
    net: "net" + bit, signalSpan: { signalId: escaped, left: bit, right: bit, width: 1 }
  })));
  const ids = terminals.map(([nodeId, pin]) =>
    "bus-wire:" + JSON.stringify([nodeId, pin, "sink", escaped, escaped, 1, 0]));
  for (const order of [edges, edges.toReversed()]) {
    const projected = projectNetlistBuses({ nodes: [], edges: order });
    assert.deepEqual(projected.edges.map(edge => edge.id).sort(), ids.toSorted());
    const joined = projectForeignTerminalJoins(projected);
    assert.equal(joined.nodes[0].id, "bus-join:" + JSON.stringify(["sink", escaped]));
    edges.forEach((edge, i) =>
      assert.deepEqual(projected.busProjection.displayEdgeIds[edge.id], [ids[Math.floor(i / 2)]]));
  }
});

test("equal interval records follow JSON-quoted ID order when traversal runs out of steps", () => {
  const range = { signalId: escaped, left: 0, right: 3 };
  const drivers = ["a", "\0", "0"].map(id => ({ id, ...range }));
  for (const order of [drivers, drivers.toReversed()]) {
    const index = createSignalIntervalIndex({ drivers: order });
    const result = index.queryDirect(range, { maximumQuerySteps: 2 });
    assert.equal(result.stats.steps, 2);
    assert.equal(result.diagnostics[0].code, "interval.query-budget");
    // The root of the interval tree is the median of "0", "\u0000", "a".
    assert.deepEqual(result.matches.map(match => match.recordId), ["\0"]);
  }
});

test("physical slot ranges for delimiter lookalikes do not leak between pins", () => {
  const nodes = terminals.map(([id]) => ({ id }));
  const drivers = terminals.map(([nodeId, pin], i) => ({
    id: "driver" + i, signalId: escaped + i, left: 0, right: i + 1, endpoint: { nodeId, pin, rawPin: pin }
  }));
  const query = createSignalConnectionQuery({ nodes, signalConnections: { drivers } });
  assert.equal(query.physicalSlots.length, 2);
  for (const driver of drivers) {
    const result = query.queryDrivers(driver);
    assert.equal(result.matches[0].proof.kind, "exact-slot");
    assert.equal(result.matches[0].projections[0].nodeId, driver.endpoint.nodeId);
  }
});

test("duplicate pin requests keep the JSON signature tie-breaker at the detail budget", () => {
  const nets = ["z", "a"].map(name => ({ name, range: { msb: 3, lsb: 0, width: 4 } }));
  const pins = nets.map(({ name }) => ({ pin: escaped, net: name }));
  for (const order of [pins, pins.toReversed()]) {
    const resolver = createModuleConnectionResolver({ nets, cells: [{ instance: escaped, pins: order }] },
      { maximumMaterializedBits: 4, connectionMode: "bits" });
    assert.deepEqual(pins.map(pin => resolver.getPinEndpoints(pin).length), [1, 4]);
    assert.equal(resolver.detailBudget.reservedBits, 4);
    assert.equal(resolver.detailBudget.materializedBits, 4);
  }
});
