import { objectRefToNodeId } from "../domains/netlist/graph_object_refs.js";

// Repainting a selected node must keep its logical identity when the display
// node represents several ports or bits. A different target remains a new selection.
export function retainedSingleNodeSelection(singleViewSession, fullGraph, displayGraph, nodeId) {
  if (!nodeId) return {};
  const objectRef = singleViewSession?.readState?.()?.selectedObjectRef;
  if (!objectRef || objectRef.kind === "net") return {};
  const sourceId = objectRefToNodeId(objectRef, fullGraph);
  const displayId = objectRefToNodeId(objectRef, displayGraph);
  return sourceId === nodeId || displayId === nodeId ? { objectRef } : {};
}
