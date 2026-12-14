import { addPortSlot } from './port_index.js';

// Each pass owns its values. Avoid an intermediate array of all ports.
// Only private indexes may transfer their short prefix to IdMap.
export function indexRoutingPorts(nodes, value, compact = true) {
  let ports = new Map();
  // Match flatMap/map's fixed input lengths and sparse-array traversal.
  nodes.forEach(node => {
    node.ports.forEach(port => {
      ports = addPortSlot(ports, port.id, value(port, node), compact);
    });
  });
  return ports;
}
