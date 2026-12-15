import { fixedYosysOutput, splitYosysDependencies } from "./yosys_reconvergence.js";

// Focused commits an induced subgraph. Recover its logical connections from
// the source adjacency so routing exclusions and fanout hubs stay geometric.
const sourceIndexes = new WeakMap();

export function preserveAliasDriverAmbiguity(normalized, raw) {
  if (!normalized.aliases?.length || !raw.diagnostics?.some((entry) => entry.driverCount > 1)) return normalized;
  const aliases = new Set(normalized.aliases.map((alias) => alias.nodeId));
  const first = new Map(), ambiguous = new Set();
  for (const edge of raw.edges) {
    if (!aliases.has(edge.target)) continue;
    const driver = JSON.stringify([edge.source, edge.sourcePin]);
    if (first.has(edge.target) && first.get(edge.target) !== driver) ambiguous.add(edge.net);
    first.set(edge.target, driver);
  }
  // Workspace artifacts snapshot the graph. Persist only the names needed to
  // qualify folded wires, independent of any object or array identity.
  return ambiguous.size ? { ...normalized, ambiguousAliasInputs: [...ambiguous].sort() } : normalized;
}

export function fixedOutput(node, pin) {
  if (node?.kind === "constant") return true;
  if (node?.kind !== "cell") return false;
  const source = node.semanticInferenceSource ?? node.inferenceSource;
  if (source === "library") return node.libraryInfo?.logicStatus === "constant" ||
    /^[01]$/.test(node.libraryInfo?.functions?.[pin]?.trim?.() || "");
  if (source === "builtin") return node.builtinInfo?.status === "combinational" &&
    node.builtinInfo.outputs?.[String(pin).replace(/^\\/, "")]?.length === 0;
  return fixedYosysOutput(node, pin);
}

// Resolve uncertainty once per folded path. A shared predecessor can
// affect many branches, including loads far below a conflicting driver.
function ambiguousFoldedPaths(graph, ambiguous) {
  if (!ambiguous.size) return () => false;
  const affected = new Set((graph.aliases || []).filter(alias => ambiguous.has(alias.rhs)).map(alias => alias.nodeId));
  if (graph.collapsedAliasParents) {
    const children = new Map();
    for (const [id, parent] of graph.collapsedAliasParents) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(id);
    }
    for (const id of affected) {
      for (const child of children.get(id) || []) affected.add(child);
    }
    return edge => affected.has(edge.collapsedAliasHead);
  }
  const seen = new Map();
  return edge => {
    const path = edge.collapsedAliasNodeIds;
    if (!path?.length) return false;
    if (!seen.has(path[0])) seen.set(path[0], path.some(id => affected.has(id)));
    return seen.get(path[0]);
  };
}

export function sourceIndex(graph) {
  let index = sourceIndexes.get(graph);
  if (index) return index;
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const outgoing = new Map(), drivers = new Map(), ambiguous = new Set(graph.ambiguousAliasInputs);
  for (const edge of graph.edges) {
    const endpoint = JSON.stringify([edge.source, edge.sourcePin]);
    if (drivers.has(edge.net) && drivers.get(edge.net) !== endpoint) ambiguous.add(edge.net);
    drivers.set(edge.net, endpoint);
  }
  const ambiguousPath = ambiguousFoldedPaths(graph, ambiguous);
  const ambiguousAliases = new Set(), ambiguousQueue = [];
  const uncertain = (edge) => ambiguousAliases.has(edge.source) || ambiguous.has(edge.net) ||
    ambiguousPath(edge);
  const aliasDrivers = new Map(), pending = [];
  const ports = new Map();
  function canUse(node, pin, expected) {
    if (node.ref?.direction === "inout") return false;
    if (node.kind !== "cell") return true;
    let rule = node.pinDirections?.[pin];
    if (!rule) {
      if (!ports.has(node.id)) ports.set(node.id, new Map((node.portDescriptors || []).map((port) => [port.pin, port])));
      const port = ports.get(node.id).get(pin);
      rule = node.pinDirections?.[port?.rawPin] || port;
    }
    return rule?.source !== "fallback-guarantee" && rule?.direction === expected;
  }
  function driverIssue(node, pin) {
    if (node.kind === "implicit") return "missing-driver";
    if (node.kind === "assign") return aliasDrivers.get(node.id)?.issue;
    return canUse(node, pin, "output") ? null : "ambiguous-pin-direction";
  }
  function propagate(edge, signal) {
    if (nodes.get(edge.target)?.kind !== "assign" || aliasDrivers.has(edge.target) || uncertain(edge)) return;
    aliasDrivers.set(edge.target, signal); pending.push(edge.target);
  }
  for (const edge of graph.edges) {
    if (!outgoing.has(edge.source)) outgoing.set(edge.source, []);
    outgoing.get(edge.source).push(edge);
    if (nodes.get(edge.target)?.kind !== "assign") continue;
    if (uncertain(edge) && !ambiguousAliases.has(edge.target)) {
      ambiguousAliases.add(edge.target); ambiguousQueue.push(edge.target);
    }
    const source = nodes.get(edge.source);
    if (source.kind !== "assign") {
      propagate(edge, { key: JSON.stringify([edge.source, edge.sourcePin]), sourceId: source.id, fixed: fixedOutput(source, edge.sourcePin),
        issue: driverIssue(source, edge.sourcePin) });
    }
  }
  for (let i = 0; i < ambiguousQueue.length; i++) for (const edge of outgoing.get(ambiguousQueue[i]) || []) {
    if (nodes.get(edge.target)?.kind === "assign" && !ambiguousAliases.has(edge.target)) {
      ambiguousAliases.add(edge.target); ambiguousQueue.push(edge.target);
    }
  }
  for (let i = 0; i < pending.length; i++) for (const edge of outgoing.get(pending[i]) || []) propagate(edge, aliasDrivers.get(pending[i]));
  index = { nodes, outgoing, uncertain, aliasDrivers, driverIssue, canUse };
  sourceIndexes.set(graph, index);
  return index;
}

export function cellRole(node) {
  if (node.signalJoin) return "boundary";
  if (node.kind !== "cell") return node.kind;
  return !node.referencedModuleName && (node.dependencyModel === "scalar" || node.dependencyModel === "rtlil")
    ? "gate" : "boundary";
}

export function createNetlistReconvergenceScope(fullGraph, graph) {
  const source = sourceIndex(fullGraph);
  const nodes = [], edges = [], reasons = new Set();
  // Whole omits isolated, undriven terminal pairs only. They are still a
  // boundary for analysis, but cannot supply a traversable logic path.
  if (graph.hiddenOutputBits) reasons.add("missing-driver");
  const displayNodes = new Map(), displayEdges = new Map();
  const dependencies = new Map(), links = new Set();
  function link(source, target) {
    const id = "dependency:" + JSON.stringify([source, target]);
    if (links.has(id)) return;
    links.add(id);
    edges.push({ id, source, target });
  }
  const included = new Set(graph.nodes.map((node) => node.id).filter((id) => source.nodes.has(id)));
  for (const id of [...included].sort()) {
    const node = source.nodes.get(id);
    let role = cellRole(node);
    if (node.signalJoin) reasons.add("compact-display-boundary");
    const alias = source.aliasDrivers.get(id);
    if (role === "assign" && (!alias || alias.issue)) role = "boundary";
    if (alias?.fixed) role = "constant";
    displayNodes.set(id, { id, label: node.label || id });
    const split = role === "gate" && splitYosysDependencies(node, { nodes, displayNodes, reasons, link });
    if (split) dependencies.set(id, split);
    else nodes.push({ id, role });
  }
  const outputs = new Set(), mergeInputs = new Map();
  let visibleEdgeCount = 0;
  for (const id of included) {
    const node = source.nodes.get(id), role = cellRole(node);
    for (const edge of source.outgoing.get(id) || []) {
      if (!included.has(edge.target)) {
        // A visible implicit source may terminate on a bundled output in
        // Focused or Show Path. Count only its actual member in this view.
        if (node.kind === "implicit" && source.nodes.get(edge.target)?.kind === "output" &&
            Object.hasOwn(graph.busProjection?.displayNodeIds || {}, edge.target) &&
            (!graph.pathEdgeIds || (graph.path?.logicalEdgeIds || graph.pathEdgeIds).has(edge.id))) {
          reasons.add("missing-driver");
        }
        continue;
      }
      if (graph.pathEdgeIds && !graph.pathEdgeIds.has(edge.id)) continue;
      visibleEdgeCount++;
      if (source.uncertain(edge)) { reasons.add("multiple-drivers"); continue; }
      const target = source.nodes.get(edge.target);
      const issue = source.driverIssue(node, edge.sourcePin);
      if (issue) { reasons.add(issue); continue; }
      if (!source.canUse(target, edge.targetPin, "input")) { reasons.add("ambiguous-pin-direction"); continue; }
      let driver = id;
      if (node.kind === "cell" || node.signalJoin) {
        driver = "driver:" + JSON.stringify([id, edge.sourcePin]);
        if (!outputs.has(driver)) {
          outputs.add(driver);
          const split = dependencies.get(id);
          const fixed = fixedOutput(node, edge.sourcePin);
          nodes.push({ id: driver, role: fixed ? "constant" : "driver" });
          displayNodes.set(driver, { id, label: (node.label || id) + "." + edge.sourcePin });
          if (role === "gate" && !fixed && !split?.unresolved) {
            if (split) for (const gate of split.outputs.get(edge.sourcePin) || []) link(gate, driver);
            else edges.push({ id: "within:" + driver, source: id, target: driver });
          }
        }
      }
      // Boundaries can start a new signal at an output. Incoming wires stop
      // at the boundary body and can never reach the output vertex.
      const key = "wire:" + JSON.stringify([driver, edge.net, edge.target, edge.targetPin]);
      if (displayEdges.has(key)) continue;
      const arc = { id: key, source: driver, target: edge.target };
      edges.push(arc);
      const split = dependencies.get(edge.target);
      if (split || source.aliasDrivers.size && cellRole(target) === "gate") {
        // Transparent aliases of one physical driver feeding several input
        // pins are a single branch. Join them before the candidate gate.
        const physical = source.aliasDrivers.get(id)?.key || JSON.stringify([id, edge.sourcePin]);
        const terminal = "input-pin:" + JSON.stringify([edge.target, physical]);
        const first = mergeInputs.get(terminal);
        if (split) {
          if (!displayNodes.has(terminal)) {
            nodes.push({ id: terminal, role: "terminal" });
            displayNodes.set(terminal, displayNodes.get(edge.target));
          }
          arc.target = terminal;
          for (const gate of split.inputs.get(edge.targetPin) || []) link(terminal, gate);
        } else if (!first) mergeInputs.set(terminal, arc);
        else {
          if (!displayNodes.has(terminal)) {
            nodes.push({ id: terminal, role: "terminal" });
            displayNodes.set(terminal, displayNodes.get(edge.target));
            edges.push({ id: "within:" + terminal, source: terminal, target: edge.target });
            first.target = terminal;
          }
          arc.target = terminal;
        }
      }
      displayEdges.set(key, { id: edge.id, net: edge.net,
        label: displayNodes.get(driver).label + " → " + (target.label || target.id) + "." + edge.targetPin + " · " + edge.net });
    }
  }
  const compare = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  nodes.sort(compare); edges.sort(compare);
  const model = { nodes, edges, reasons: [...reasons].sort() };
  const hubInputs = new Map(), hubs = new Map();
  for (const edge of graph.edges) if (edge.id.endsWith(":hub-in")) hubInputs.set(edge.target, edge.id);
  for (const edge of graph.edges) if (edge.id.endsWith(":hub-out") && hubInputs.has(edge.source)) {
    hubs.set(edge.id.slice(0, -8), [hubInputs.get(edge.source), edge.id]);
  }
  return { model, displayNodes, displayEdges, visibleCount: included.size, visibleEdgeCount,
    unrouted: new Set(graph.unroutedNets || []), hubs };
}

export function sameNetlistReconvergenceScope(previous, current) {
  if (!previous) return false;
  const a = previous.model, b = current.model;
  return a.nodes.length === b.nodes.length && a.edges.length === b.edges.length && a.reasons.length === b.reasons.length &&
    a.reasons.every((reason, i) => reason === b.reasons[i]) &&
    a.nodes.every((node, i) => node.id === b.nodes[i].id && node.role === b.nodes[i].role) &&
    a.edges.every((edge, i) => edge.id === b.edges[i].id && edge.source === b.edges[i].source && edge.target === b.edges[i].target);
}
