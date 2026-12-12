import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { DEFAULT_NETLIST_PRESENTATION_POLICY, normalizeNetlistPresentationPolicy, hasHierarchyImplementation, hasHierarchyPinTargets } from "../../src/domains/netlist/netlist_presentation_policy.js";
import { createNetlistScene } from "../../src/domains/netlist/netlist_scene.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";

test("blackbox interfaces retain pin hit targets without claiming an implementation", () => {
  const node = { kind: "cell", referencedModuleName: "iface", ref: { blackbox: true } };
  assert.equal(hasHierarchyPinTargets(node), true);
  assert.equal(hasHierarchyImplementation(node), false);
  assert.equal(hasHierarchyImplementation({ ...node, ref: { blackbox: false } }), true);
  assert.equal(hasHierarchyImplementation({ ...node, ref: {} }), true);
});

test("new Single and Compare workspaces default to conventional gate symbols", () => {
  assert.equal(DEFAULT_NETLIST_PRESENTATION_POLICY.gateSymbolMode, "conventional");
  assert.equal(normalizeNetlistPresentationPolicy().gateSymbolMode, "conventional");
  assert.equal(normalizeNetlistPresentationPolicy({ gateSymbolMode: "invalid" }).gateSymbolMode, "conventional");
  assert.equal(normalizeNetlistPresentationPolicy({ gateSymbolMode: "rectangle" }).gateSymbolMode, "rectangle");

  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  assert.equal(state.presentationPolicy.gateSymbolMode, "conventional");
  assert.equal(state.compare.presentationPolicies.left.gateSymbolMode, "conventional");
  assert.equal(state.compare.presentationPolicies.right.gateSymbolMode, "conventional");

  const scene = createNetlistScene({ nodes: [{ id: "cell:and", kind: "cell", gateKind: "and", label: "u_and",
    x: 0, y: 0, width: 100, height: 60, ports: [] }], edges: [] });
  assert.match(scene.readNodes(0, 1)[0].attributes.class, /gate-conventional/);
});
