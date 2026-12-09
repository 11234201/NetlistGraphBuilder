import { createMeasuredLayoutGraph } from "../contracts/measured_graph.js";
import { buildNodePorts, measureNode, DEFAULT_CELL_PIN_PITCH } from "./nodeGeometry.js";
import { buildFocusedFaninTreeBlocks } from "./layered/focusedTreeBlocks.js";

/** Compatibility adapter for raw schematic graphs and the domain measurement boundary. */
export function measureLegacyLayoutGraph(graph, options = {}) {
  const cellPinPitch = options.cellPinPitch ?? DEFAULT_CELL_PIN_PITCH;
  const nodes = new Map();
  const portLayout = { mode: "side-distributed", pitch: Number(cellPinPitch) || null };
  const zeroOffset = { x: 0, y: 0 };
  for (const node of graph.nodes) {
    const prepared = options.prepareNodeGeometry?.(node, cellPinPitch);
    const size = prepared?.size ?? (options.respectExistingSize !== false && Number.isFinite(node.width) && Number.isFinite(node.height)
      ? node : measureNode(node, cellPinPitch));
    const pitch = prepared?.cellPinPitch ?? cellPinPitch;
    const override = options.nodeSizes?.get(node.id);
    const sized = { ...(prepared?.node ?? node), width: override?.width || size.width, height: override?.height || size.height };
    // buildNodePorts owns these fresh records; adding the contract ID needs no
    // intermediate port copy and never changes graph/descriptor input records.
    const ports = buildNodePorts(sized, sized, pitch);
    for (const port of ports) port.id = `${port.direction}:${encodeURIComponent(port.pin ?? port.rawPin)}`;
    nodes.set(node.id, { width: sized.width, height: sized.height, ports,
      connectionOffsets: { source: node.kind === "cell" && node.outputBubble === true ? { x: 10, y: 0 } : zeroOffset, target: zeroOffset },
      ...(options.nodeSpacing?.has(node.id) ? { nodeSpacing: options.nodeSpacing.get(node.id) } : {}),
      portLayout: pitch === cellPinPitch ? portLayout : { ...portLayout, pitch: Number(pitch) || null }
    });
  }
  return createMeasuredLayoutGraph(graph, { nodes,
    orderGroups: options.focusedOrderGroups ? buildFocusedFaninTreeBlocks(graph.nodes, graph.edges).entries : [],
    orderChains: options.orderChains || [] });
}

export function restoreLegacyLayoutGraph(graph, sourceGraph) {
  const sourceNodes = new Map(sourceGraph.nodes.map((node) => [node.id, node]));
  return { ...graph, nodes: graph.nodes.map((node) => {
    const { connectionOffsets, portLayout, ...legacy } = node;
    const source = sourceNodes.get(node.id);
    if (Object.hasOwn(source, "connectionOffsets")) legacy.connectionOffsets = source.connectionOffsets;
    if (Object.hasOwn(source, "portLayout")) legacy.portLayout = source.portLayout;
    legacy.ports = node.ports.map(({ id, ...port }) => port);
    return legacy;
  }) };
}
