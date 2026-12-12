import test from "node:test";
import assert from "node:assert/strict";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { findGraphNodesByName } from "../../src/domains/netlist/graph_object_refs.js";
import { adoptWorkerSnapshot, immutableSnapshot } from "../../src/foundation/immutable_snapshot.js";

test("root inspection does not resolve unrelated cells or lose referenced attributes", () => {
  const node = { id: "c", kind: "cell", referencedModuleName: "child", ref: { pins: [] } };
  const top = { name: "top", get cells() { assert.fail("Root inspection scanned every cell"); } };
  const child = { name: "child", attributes: [{ key: "size", value: 12 }] };
  const hierarchyContext = { currentModule: top, design: { modules: [top, child] }, occurrencePath: [] };
  const details = inspectGraphNode({ nodes: [node], edges: [] }, node, { hierarchyContext });
  assert.deepEqual(details.hierarchyConnections, []);
  assert.deepEqual(details.moduleAttributes, child.attributes);
});

test("selected-node pin indexing keeps direction, feedback edges and net-specific peers", () => {
  const node = { id: "c", label: "u", kind: "cell",
    ref: { pins: [{ pin: "D" }, { pin: "Q" }] },
    pinEndpoints: [{ rawPin: "D", pin: "D", name: "feedback" }, { rawPin: "D", pin: "D", name: "other" },
      { rawPin: "Q", pin: "Q", name: "feedback" }] };
  const peer = { id: "p", label: "in" };
  const graph = { nodes: [node, peer], edges: [
    { id: "a", source: "p", sourcePin: "Y", target: "c", targetPin: "D", net: "other" },
    { id: "b", source: "c", sourcePin: "Q", target: "c", targetPin: "D", net: "feedback" }
  ] };
  const rows = inspectGraphNode(graph, node).connections;
  assert.deepEqual(rows.map(row => [row.direction, row.netTarget.name, row.peers]), [
    ["input", "feedback", "u.Q"], ["input", "other", "in.Y"], ["output", "feedback", "u.D"]
  ]);
});

test("reused name lookups isolate graph, kind, occurrence and caller-owned arrays", async () => {
  const makeNode = (id, occurrencePath) => ({ id, kind: "cell",
    providerObjectRef: { kind: "cell", canonicalId: "same", occurrencePath } });
  const graph = { providerSourceRefs: true, nodes: [makeNode("r", []), makeNode("n", ["nested"])] };
  const { graph: owned } = await adoptWorkerSnapshot({ graph });
  const ids = (source, path) => findGraphNodesByName(source, "cell", "same", path).map(node => node.id);
  const old = findGraphNodesByName(owned, "cell", "same");
  old.length = 0;
  assert.deepEqual(ids(owned), ["r", "n"]);
  const path = [];
  assert.deepEqual(ids(owned, path), ["r"]);
  path.push("nested");
  assert.deepEqual(ids(owned, new Array(1)), []);
  assert.deepEqual(ids(owned, path), ["n"]);
  assert.deepEqual(findGraphNodesByName(owned, "port", "same", path), []);
  assert.deepEqual(ids(immutableSnapshot({ ...owned, nodes: [] }), path), []);
  const mutable = Object.freeze({ providerSourceRefs: true, nodes: [makeNode("first", [])] });
  assert.deepEqual(ids(mutable), ["first"]);
  mutable.nodes.push(makeNode("last", []));
  assert.deepEqual(ids(mutable), ["first", "last"]);
});
