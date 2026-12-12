// A physical slot can cover many bits. Partition only at existing slot
// boundaries, in formal LSB order, independent of the connected net's range.
function pinIntervals(node) {
  const groups = new Map(node.operatorInfo.ports.map(port => [port.name, []]));
  for (const slot of node.pinEndpoints) {
    if (!groups.has(slot.rawPin) || slot.unresolved || slot.connectionRepetitions?.length ||
        !Number.isSafeInteger(slot.width) || slot.width <= 0) return null;
    groups.get(slot.rawPin).push(slot);
  }
  const intervals = new Map();
  for (const { name, actualWidth } of node.operatorInfo.ports) {
    const slots = groups.get(name).sort((a, b) => b.connectionIndex - a.connectionIndex);
    let offset = 0;
    const runs = [];
    for (const slot of slots) {
      if (slot.connectionIndex !== slots.length - 1 - runs.length) return null;
      offset += slot.width;
      runs.push({ pin: slot.pin, end: offset });
    }
    if (!runs.length || offset !== actualWidth) return null;
    intervals.set(name, runs);
  }
  return intervals;
}

const layouts = new WeakMap();
function splitLayout(node) {
  const info = node.operatorInfo;
  if (info?.match?.source !== "known-yosys-type" || info.analysisSemantics !== "combinational" ||
      node.hasExplicitGateKind || node.referencedModuleName || node.signalJoin || !node.pinEndpoints) return null;
  if (!layouts.has(node)) layouts.set(node, readLayout(node));
  return layouts.get(node);
}

function readLayout(node) {
  const info = node.operatorInfo;
  // The graph omits the endpoint array when every pin is a whole signal.
  if (node.pinEndpoints.length === info.ports.length &&
      !node.pinEndpoints.some(pin => pin.unresolved || pin.connectionRepetitions?.length)) return null;
  const pins = pinIntervals(node);
  if (!pins) return { unresolved: true };
  const y = pins.get("Y");
  let width = y.at(-1).end;
  if (info.family === "REDUCE_XOR") width = 1;
  else if (info.signed === false) {
    // Zero extension cuts AND off at the shorter input. An unsigned sum
    // can use one extra carry bit, while OR and XOR stop at the longer input.
    const aw = pins.get("A").at(-1).end, bw = pins.get("B").at(-1).end;
    width = Math.min(width, info.family === "AND" ? Math.min(aw, bw) :
      Math.max(aw, bw) + Number(info.family === "ADD"));
  }
  const constants = new Set(y.filter((slot, i) => i > 0 && y[i - 1].end >= width).map(slot => slot.pin));
  return { pins, width, constants };
}

// Alias propagation can run before a visible scope exists or after Focused
// has hidden the producing cell. Both paths use the same physical slots.
export function fixedYosysOutput(node, pin) {
  return splitLayout(node)?.constants?.has(pin) === true;
}

// Only verified, split RTLIL operators need internal vertices. Terminal nodes
// preserve physical driver identity and do not add levels to witness paths.
export function splitYosysDependencies(node, { nodes, displayNodes, reasons, link }) {
  const layout = splitLayout(node);
  if (!layout) return null;
  const { pins, width } = layout, info = node.operatorInfo;
  const inputs = new Map(), outputs = new Map();
  const add = (map, pin, id) => {
    if (!map.has(pin)) map.set(pin, []);
    map.get(pin).push(id);
  };
  function vertex(role, offset) {
    const id = "operator:" + JSON.stringify([node.id, role, offset]);
    nodes.push({ id, role });
    displayNodes.set(id, displayNodes.get(node.id));
    return id;
  }
  if (!pins) {
    reasons.add("compact-display-boundary");
    return { inputs, outputs, unresolved: true };
  }
  const y = pins.get("Y"), a = pins.get("A"), b = pins.get("B");
  if (info.family === "REDUCE_XOR") {
    const gate = vertex("gate", 0);
    for (const slot of a) add(inputs, slot.pin, gate);
    add(outputs, y[0].pin, gate); // Higher result bits are zero.
    return { inputs, outputs };
  }
  let ai = 0, bi = 0, yi = 0, low = 0, carry = null;
  while (low < width) {
    const end = Math.min(a[ai]?.end ?? width, b[bi]?.end ?? width, y[yi].end, width);
    const gate = vertex("gate", low);
    // Share lower input dependencies as a prefix instead of connecting every
    // low lane to every higher sum bit. A carry is not another physical gate.
    const nextCarry = info.family === "ADD" && end < width ? vertex("terminal", low) : null;
    for (const slot of [a[ai] ?? (info.signed && a.at(-1)), b[bi] ?? (info.signed && b.at(-1)), pins.get("S")?.[0]]) {
      if (!slot) continue;
      add(inputs, slot.pin, gate);
      if (nextCarry) add(inputs, slot.pin, nextCarry);
    }
    if (carry) {
      link(carry, gate);
      if (nextCarry) link(carry, nextCarry);
    }
    add(outputs, y[yi].pin, gate);
    if (a[ai]?.end === end) ai++;
    if (b[bi]?.end === end) bi++;
    if (y[yi].end === end) yi++;
    low = end;
    carry = nextCarry;
  }
  return { inputs, outputs };
}
