import assert from "node:assert/strict";
import test from "node:test";
import { projectProviderPathPresentation } from "../../src/domains/netlist/provider_path_presentation.js";
import { createHierarchyGroupOverlay } from "../../src/render/hierarchy_group_overlay.js";
import { graphNodeToObjectRef } from "../../src/domains/netlist/graph_object_refs.js";

const source = path => ({ canonicalId: "buf0", displayName: "Buffer <0>", escaped: false, kind: "cell",
  moduleName: "child", occurrencePath: path, signalSpan: null });
function fixture() {
  return { moduleName: "top", view: { providerTrace: true },
    nodes: [["left-derived", ["u0"]], ["right-derived", ["u1", "nested/u[0]"]]].map(([id, path], index) => ({
      id, kind: "cell", label: id, ref: { instance: id }, providerObjectRef: source(path),
      x: index * 300, y: 30, width: 60, height: 40 })),
    edges: [{ id: "wire", source: "left-derived", target: "right-derived" }] };
}

test("Provider path presentation reuses hierarchy overlay and preserves both source identities and derived graph IDs", () => {
  const graph = fixture(), before = JSON.stringify(graph);
  const presented = projectProviderPathPresentation(graph, { rootModuleName: "top", occurrencePath: [] });
  assert.equal(presented.view.mode, "cross-hierarchy-path"); assert.equal(presented.view.providerTrace, true);
  assert.equal(presented.edges, graph.edges);
  assert.deepEqual(presented.nodes.map(node => node.id), ["left-derived", "right-derived"]);
  assert.deepEqual(presented.nodes.map(node => node.label), ["Buffer <0>", "Buffer <0>"]);
  assert.deepEqual(presented.nodes[1].hierarchyPath, ["u1", "nested/u[0]"]);
  assert.equal(presented.nodes[1].subtitle, "u1/nested/u[0]");
  const ref = graphNodeToObjectRef(presented.nodes[1], { documentId: "doc", unitId: "top" });
  assert.equal(ref.unitId, "child"); assert.equal(ref.localId, "buf0"); assert.deepEqual(ref.occurrencePath, ["u1", "nested/u[0]"]);
  const overlay = createHierarchyGroupOverlay(presented.nodes, presented.edges, presented.hierarchyRootModuleName);
  const labels = overlay.map(group => group.children.find(child => child.tag === "text").children[0].value);
  assert.deepEqual(labels, ["top/u0", "top/u1/nested/u[0]"]);
  const permuted = projectProviderPathPresentation({ ...graph, nodes: [...graph.nodes].reverse(), edges: [...graph.edges].reverse() }, { rootModuleName: "top" });
  assert.deepEqual(createHierarchyGroupOverlay(permuted.nodes, permuted.edges, "top"), overlay);
  assert.equal(JSON.stringify(graph), before);
});

test("unchanged root ports retain their existing canonical bit identity and use the explicit query occurrence group", () => {
  const graph = { moduleName: "child", nodes: [{ id: "input:A[0]", kind: "input", label: "A[0]", ref: { name: "A[0]", occurrencePath: ["u0"] } }], edges: [] };
  const presented = projectProviderPathPresentation(graph, { rootModuleName: "top", occurrencePath: ["u0"] });
  assert.equal(presented.nodes[0].label, "A[0]"); assert.deepEqual(presented.nodes[0].hierarchyPath, ["u0"]);
  assert.equal(graphNodeToObjectRef(presented.nodes[0], { documentId: "doc", unitId: "child" }).localId, "A[0]");
  assert.throws(() => projectProviderPathPresentation(graph, { rootModuleName: "" }), TypeError);
});
