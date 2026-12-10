import assert from "node:assert/strict";
import test from "node:test";
import { createSchematicSelectionController, matchesSchematicNet, readSchematicConnectionHit } from "../../src/ui/schematic_selection_controller.js";
import { getViewportHost } from "../../src/ui/viewport_host.js";

function selectable(kind, data = {}) {
  const classes = new Set([kind]);
  return { dataset: data, classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) }, classes };
}

test("schematic selection controller owns node and net DOM state through restricted ports", () => {
  const oldNode = selectable("node");
  const targetNode = selectable("node");
  const firstEdge = selectable("edge", { net: "n1" });
  const secondEdge = selectable("edge", { net: "n2" });
  const calls = [];
  const container = {
    querySelectorAll(selector) {
      return selector === ".edge" ? [firstEdge, secondEdge] : [oldNode, firstEdge];
    },
    querySelector(selector) {
      if (selector.includes("cell\\:old")) return oldNode;
      return selector.includes("cell\\:u0") ? targetNode : null;
    }
  };
  const controller = createSchematicSelectionController({
    container,
    onNodeSelection: (value) => calls.push(["node", value]),
    onNetSelection: (value) => calls.push(["net", value])
  });

  getViewportHost(container).setSelection({ nodeIds: ["cell:old"], netName: "n1" });
  controller.selectNode("cell:u0");
  assert.equal(oldNode.classes.has("is-selected"), false);
  assert.equal(targetNode.classes.has("is-selected"), true);
  controller.selectNet("n2");
  assert.equal(firstEdge.classes.has("is-selected"), false);
  assert.equal(secondEdge.classes.has("is-selected"), true);
  assert.deepEqual(calls, [["node", "cell:u0"], ["net", "n2"]]);
});

test("schematic selection controller validates its bounded dependencies", () => {
  assert.throws(() => createSchematicSelectionController({}), /requires a container/);
});

test("shared segments match complete logical edge IDs when highlighting a destination branch", () => {
  const shared = selectable("edge", { net: "a[7:0]", edgeId: "edge:two", sharedEdgeIds: '["edge:two","edge,one"]' });
  const unrelated = selectable("edge", { net: "y[7:0]", edgeId: "edge:two" });
  assert.equal(matchesSchematicNet(shared, "y[15:8]", new Set(["edge,one"])), true);
  assert.equal(matchesSchematicNet(shared, "y[15:8]", new Set(["one"])), false);
  assert.equal(matchesSchematicNet(unrelated, "y[15:8]", new Set(["edge,one"])), false);
});

test("schematic pointer hits read tap, bus trunk, and ordinary wire nets", () => {
  const tap = selectable("tap", { busTapNet: "bus[3:2]" });
  const common = selectable("common", { busCommonNet: "bus-join:output:trunk" });
  const edge = selectable("edge", { net: "n1" });
  const target = ancestors => ({ closest: selector => ancestors[selector] || null });
  assert.equal(readSchematicConnectionHit(target({ "[data-bus-tap-net]": tap })), "bus[3:2]");
  assert.equal(readSchematicConnectionHit(target({ "[data-bus-common-net]": common })), "bus-join:output:trunk");
  assert.equal(readSchematicConnectionHit(target({ "[data-edge-id]": edge })), "n1");
  assert.equal(readSchematicConnectionHit(target({ "[data-node-id]": selectable("node") })), null);
});
