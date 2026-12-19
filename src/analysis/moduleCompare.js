export function recommendModulePair(modules, moduleName) {
  const source = modules.find((item) => item.name === moduleName);
  if (!source) return null;
  const name = source.originalName || source.name;
  const peers = modules.filter((item) => item !== source);
  // Exact original identity across imported files wins over any spelling hint.
  const exact = peers.filter((item) => (item.originalName || item.name) === name);
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  // A recommendation is optional. Only suggest a unique actual module whose
  // complete name is wrapped by delimited text; never strip a private suffix
  // table, fold Verilog case, or choose an ambiguous peer by array order.
  const candidates = peers.filter((item) => {
    const peerName = item.originalName || item.name;
    return containsDelimitedName(name, peerName) || containsDelimitedName(peerName, name);
  });
  return candidates.length === 1 ? candidates[0] : null;
}

function containsDelimitedName(wrapper, name) {
  if (!name || wrapper.length <= name.length) return false;
  let start = wrapper.indexOf(name), attempts = 0;
  while (start >= 0 && attempts++ < 32) {
    const end = start + name.length;
    if ((start === 0 || /[_.-]/u.test(wrapper[start - 1])) &&
        (end === wrapper.length || /[_.-]/u.test(wrapper[end]))) return true;
    start = wrapper.indexOf(name, start + 1);
  }
  return false;
}

export function alignModulePorts(leftModule, rightModule) {
  const left = new Map(leftModule.ports.map((port) => [port.name, port]));
  const right = new Map(rightModule.ports.map((port) => [port.name, port]));
  const names = [...new Set([...leftModule.portOrder, ...rightModule.portOrder])];
  return names.map((name) => {
    const leftPort = left.get(name) || null;
    const rightPort = right.get(name) || null;
    const matched = Boolean(leftPort && rightPort &&
      leftPort.direction === rightPort.direction && rangesMatch(leftPort.range, rightPort.range));
    return {
      name,
      left: leftPort,
      right: rightPort,
      direction: leftPort?.direction || rightPort?.direction || "unknown",
      matched
    };
  }).sort(compareAlignedPorts);
}

export function compareModules(leftModule, rightModule, leftGraph, rightGraph) {
  const ports = alignModulePorts(leftModule, rightModule);
  const leftNets = new Set(leftModule.nets.map((net) => net.name));
  const rightNets = new Set(rightModule.nets.map((net) => net.name));
  const commonNets = [...leftNets].filter((name) => rightNets.has(name));
  const leftStats = analyzeGraphStats(leftGraph);
  const rightStats = analyzeGraphStats(rightGraph);
  return {
    ports,
    matchedPorts: ports.filter((port) => port.matched).map((port) => port.name),
    unmatchedPorts: ports.filter((port) => !port.matched).map((port) => port.name),
    commonNets,
    unmatchedNets: {
      left: [...leftNets].filter((name) => !rightNets.has(name)),
      right: [...rightNets].filter((name) => !leftNets.has(name))
    },
    commonGateKinds: Object.keys(leftStats.gateKinds).filter(kind => Object.hasOwn(rightStats.gateKinds, kind)),
    left: leftStats,
    right: rightStats,
    delta: {
      cells: rightStats.cells - leftStats.cells,
      logicDepth: leftStats.logicDepth === null || rightStats.logicDepth === null
        ? null : rightStats.logicDepth - leftStats.logicDepth,
      maxFanout: rightStats.maxFanout - leftStats.maxFanout
    }
  };
}

export function analyzeGraphStats(graph) {
  const cells = graph.nodes.filter(isCell);
  const gateKinds = {};
  const fanoutByNode = new Map();
  let maxFanout = 0;
  for (const node of cells) {
    const kind = gateKind(node);
    gateKinds[kind] = (gateKinds[kind] || 0) + 1;
  }
  for (const edge of graph.edges) {
    const source = edge.source;
    const fanout = (fanoutByNode.get(source) || 0) + 1;
    fanoutByNode.set(source, fanout);
    maxFanout = Math.max(maxFanout, fanout);
  }
  return {
    cells: cells.length,
    gateKinds,
    logicDepth: estimateLogicDepth(graph),
    maxFanout,
    ports: graph.nodes.filter((node) => node.kind === "input" || node.kind === "output").length,
    nets: new Set(graph.edges.map((edge) => edge.net)).size
  };
}

function estimateLogicDepth(graph) {
  const incoming = new Map(graph.nodes.map((node) => [node.id, []]));
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const edge of graph.edges) {
    incoming.get(edge.target)?.push(edge.source);
  }
  const memo = new Map(), visiting = new Set();
  let maximum = 0;
  for (const root of graph.nodes) {
    if (memo.has(root.id)) continue;
    const stack = [{ id: root.id, index: 0, maximumParentDepth: 0, entered: false }];
    while (stack.length) {
      const frame = stack.at(-1);
      if (!frame.entered) {
        frame.entered = true;
        visiting.add(frame.id);
      }
      const parents = incoming.get(frame.id) || [];
      if (frame.index < parents.length) {
        const parentId = parents[frame.index++];
        if (memo.has(parentId)) {
          frame.maximumParentDepth = Math.max(frame.maximumParentDepth, memo.get(parentId));
        } else if (visiting.has(parentId)) {
          // Depth counts cells along structural paths, including registers.
          // A back edge makes the module cyclic. Skipping it would memoize
          // a depth that depends on which end of the loop we visited first.
          return null;
        } else {
          stack.push({ id: parentId, index: 0, maximumParentDepth: 0, entered: false });
        }
        continue;
      }
      const value = (nodeById.get(frame.id)?.kind === "cell" ? 1 : 0) + frame.maximumParentDepth;
      memo.set(frame.id, value);
      maximum = Math.max(maximum, value);
      visiting.delete(frame.id);
      stack.pop();
      if (stack.length) stack.at(-1).maximumParentDepth = Math.max(stack.at(-1).maximumParentDepth, value);
    }
  }
  return maximum;
}

function rangesMatch(left, right) {
  if (!left || !right) return !left && !right;
  return left.msb === right.msb && left.lsb === right.lsb && left.width === right.width;
}

function compareAlignedPorts(a, b) {
  const rank = (direction) => direction === "input" ? 0 : direction === "output" ? 1 : 2;
  return rank(a.direction) - rank(b.direction) || a.name.localeCompare(b.name);
}

function isCell(node) {
  return node.kind === "cell";
}

export function gateKind(node) {
  const kind = node.semanticGateKind ?? node.gateKind;
  return kind === "operator" && node.operatorInfo?.family ? node.operatorInfo.family.toLowerCase() : kind || "blackbox";
}
