import assert from "node:assert/strict";
import test from "node:test";
import { providerDesignToDocument } from "../../src/domains/netlist/provider_ir_adapter.js";
import { analyzeHierarchicalCone, buildModuleConnectivityTemplates } from "../../src/domains/netlist/hierarchy_connectivity.js";

const identity = canonicalId => ({ canonicalId, displayName: canonicalId, escaped: false });
const pin = (canonicalId, direction) => ({ ...identity(canonicalId), direction, range: null });
const port = (canonicalId, direction) => ({ ...pin(canonicalId, direction), signalSpan: null });
const reference = canonicalId => ({ ...identity(canonicalId), kind: "reference", signalSpan: null });
function design() {
  const module = (name, cells, connections) => ({ ...identity(name), designId: "chip", sourceRevision: 1,
    occurrencePath: [], parameterBinding: [], ports: [port("a", "input"), port("z", "output")],
    nets: [], cells, connections, assigns: [], diagnostics: [] });
  const child = module("child", [{ ...identity("u_black"), type: "OPAQUE_DEVICE", isHinst: false, moduleName: null,
    parameterBinding: [], pins: [pin("ALPHA", "input"), pin("OMEGA", "output")] }],
  [{ cellId: "u_black", pinId: "ALPHA", signal: reference("a") }, { cellId: "u_black", pinId: "OMEGA", signal: reference("z") }]);
  const top = module("top", [{ ...identity("u0"), type: "child", isHinst: true, moduleName: "child",
    parameterBinding: [], pins: [pin("a", "input"), pin("z", "output")] }],
  [{ cellId: "u0", pinId: "a", signal: reference("a") }, { cellId: "u0", pinId: "z", signal: reference("z") }]);
  return providerDesignToDocument({ designId: "chip", sourceRevision: 1, topModules: ["top"], moduleCount: 2,
    updatedAt: "2026-12-11T00:00:00Z" }, [top, child]).model;
}

test("hierarchy templates and cross-hierarchy traversal consume the same authoritative Provider pin facts", () => {
  const source = design(), before = JSON.stringify(source);
  const templates = buildModuleConnectivityTemplates(source);
  const pins = templates.get("child").cells.find(cell => cell.instance === "u_black").pins;
  assert.equal(pins.find(pin => pin.name === "ALPHA").direction, "input");
  assert.equal(pins.find(pin => pin.name === "OMEGA").direction, "output");
  const cone = analyzeHierarchicalCone(source, { rootModuleName: "top", occurrencePath: [], kind: "net", localId: "a" },
    { templates, direction: "fanout", fanoutDepth: 1 });
  assert.ok(cone.nodes.some(node => node.localId === "u_black" && JSON.stringify(node.occurrencePath) === '["u0"]'));
  assert.equal(JSON.stringify(source), before);
});

test("explicit user directions override source facts in hierarchy templates without changing the source", () => {
  const source = design(), overrides = { cellPinDirections: { u_black: { ALPHA: "output" } } };
  const before = JSON.stringify({ source, overrides });
  const pins = buildModuleConnectivityTemplates(source, { graphOverrides: overrides }).get("child").cells[0].pins;
  assert.equal(pins.find(pin => pin.name === "ALPHA").direction, "output");
  assert.equal(pins.find(pin => pin.name === "OMEGA").direction, "output");
  assert.equal(JSON.stringify({ source, overrides }), before);
});
