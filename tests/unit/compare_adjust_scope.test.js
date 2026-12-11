import assert from "node:assert/strict";
import test from "node:test";
import { createCompareCanvasController } from "../../src/app/compare_canvas_controller.js";
import { createLegacyPort } from "../../src/app/legacy_port.js";
import { createDebugEditing } from "../../src/app/debug_editing.js";
import { registerViewportHost } from "../../src/ui/viewport_host.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";

test("Compare adjusted mounts use the injected active scope without expanding the nested legacy port", async () => {
  const graph = { moduleName: "top", layoutProvider: DEFAULT_LAYOUT_PROVIDER_ID, layoutStatus: "routed",
    nodes: [{ id: "cell:u", kind: "cell", gateKind: "buf", label: "u", x: 0, y: 0, width: 96, height: 64, ports: [] }],
    edges: [], wireRoutes: [], bounds: { x: 0, y: 0, width: 96, height: 64 }, width: 96, height: 64 };
  const raw = { calibrationMode: true, layoutPolicy: DEFAULT_LAYOUT_POLICY, compare: {
    autoGraphs: { left: graph }, graphs: { left: graph }, scenes: {}, nodePositions: { left: new Map() }, nodeSizes: { left: new Map() }
  } };
  const state = createLegacyPort(() => raw, ["calibrationMode", "layoutPolicy", "compare"], { writable: true,
    nestedFields: { compare: ["autoGraphs", "graphs", "scenes", "nodePositions", "nodeSizes"] } });
  let active = false, committed = 0;
  const elements = { leftMount: {}, rightMount: {} };
  for (const mount of Object.values(elements)) registerViewportHost(mount, { getPresentationElement: () => null });
  const controller = createCompareCanvasController({ state, elements, isCompareActive: () => active,
    debugEditing: createDebugEditing("?debug=1"), services: {
      compareViewSessions: { readState: () => ({ presentationPolicy: { gateSymbolMode: "conventional" } }) },
      async renderGraphMount(_mount, _graph, options) {
        if (!options.isCurrent()) return { cancelled: true };
        options.onMounted(); committed++;
        return { cancelled: false };
      },
      updateCompareOverrides() {}, applyCompareHighlights() {}, updateCalibrationControls() {}
    } });
  assert.throws(() => state.compare.active, /Undeclared nested state dependency/);
  assert.deepEqual(await controller.renderAdjustedCompareSide("left", { nodeId: "cell:u", position: { x: -24, y: -20 } }), { cancelled: true });
  assert.equal(raw.compare.graphs.left, graph); assert.equal(committed, 0);
  active = true;
  await controller.renderAdjustedCompareSide("left", { nodeId: "cell:u", position: { x: -24, y: -20 } });
  assert.equal(committed, 1);
  assert.equal(raw.compare.graphs.left.nodes[0].x, -24);
  assert.equal(raw.compare.graphs.left.nodes[0].y, -20);
  assert.equal(graph.nodes[0].x, 0);
});
