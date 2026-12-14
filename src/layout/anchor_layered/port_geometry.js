import { freezeRecord, PhaseError } from './protocol.js';

const layoutPass = Symbol();

// Only the private pipeline receives the frozen, validated merge output.
// Direct calls, forecasts and phase observers keep the original copy order.
export function prepareLayoutPortGeometry(input, options) {
  return preparePortGeometry(input, options, layoutPass);
}

function checkedOffset(port) {
  if (!['WEST', 'EAST'].includes(port.side)) throw new PhaseError('port_geometry', 'unsupported-flat-side', [port.id]);
  const offset = port.borderOffset ?? 0;
  if (!Number.isFinite(offset)) throw new PhaseError('port_geometry', 'invalid-border-offset', [port.id]);
  return offset;
}

const portX = (node, port, offset) => port.side === 'WEST' ? -port.width - offset : node.width + offset;

function layoutNode(node) {
  const base = node.margins;
  let { top, right, bottom, left } = base;
  let ports = node.ports;
  for (let i = 0; i < ports.length; i++) {
    const port = ports[i], x = portX(node, port, checkedOffset(port));
    // A zero-width WEST port can change from +0 to -0.
    if (!Object.is(port.x, x)) {
      if (ports === node.ports) ports = ports.slice();
      ports[i] = Object.freeze({ ...port, x });
    }
    left = Math.max(left, -x);
    right = Math.max(right, x + port.width - node.width);
    top = Math.max(top, -port.y);
    bottom = Math.max(bottom, port.y + port.height - node.height);
  }
  const margins = Object.is(top, base.top) && Object.is(right, base.right)
    && Object.is(bottom, base.bottom) && Object.is(left, base.left)
    ? base : Object.freeze({ ...base, top, right, bottom, left });
  if (ports === node.ports && margins === base) return node;
  if (ports !== node.ports) Object.freeze(ports);
  return Object.freeze({ ...node, ports, margins });
}

// Measured flat W/E port geometry, corresponding to the node-size/margin processors.
// Fixed y/anchors stay fixed; x is derived from side, width and explicit border offset.
export function preparePortGeometry(input, options = null, pass) {
  if (pass === layoutPass && options?.observe === false) {
    let nodes = input.nodes;
    for (let i = 0; i < nodes.length; i++) {
      const node = layoutNode(nodes[i]);
      if (node === nodes[i]) continue;
      if (nodes === input.nodes) nodes = nodes.slice();
      nodes[i] = node;
    }
    // All inherited records were frozen before the pass. Freeze each new
    // record at construction so no full Object.values(nodes) copy is needed.
    if (nodes !== input.nodes) Object.freeze(nodes);
    return Object.freeze({ ...input, phase: 'port_geometry', nodes });
  }
  const nodes=input.nodes.map((node)=> {
    const ports=node.ports.map((port)=> {
      const offset = checkedOffset(port);
      return { ...port, x: portX(node, port, offset) };
    });
    const margins={...node.margins};
    for(const port of ports) {
      margins.left=Math.max(margins.left,-port.x);
      margins.right=Math.max(margins.right,port.x+port.width-node.width);
      margins.top=Math.max(margins.top,-port.y);
      margins.bottom=Math.max(margins.bottom,port.y+port.height-node.height);
    }
    return {...node,ports,margins};
  });
  return freezeRecord({...input,phase:'port_geometry',nodes});
}
