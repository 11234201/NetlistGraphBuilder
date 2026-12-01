import { getCompareNodeName } from "../domains/netlist/compare_objects.js";

export function locateNetlistPathNode(node, { side, selectSingle, selectCompare, focus }) {
  if (!node) return;
  if (side && ["cell", "input", "output"].includes(node.kind)) {
    return selectCompare(node.kind === "cell" ? "cell" : "port", getCompareNodeName(node), true, side);
  }
  // Display boundaries have geometry, but no canonical Compare port identity.
  if (!side) selectSingle(node.id, false);
  return focus(node, side);
}
