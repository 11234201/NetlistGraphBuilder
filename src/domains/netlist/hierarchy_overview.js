import { getSignalConnectionQuery } from "../../netlist/signal_connection_query.js";
import { connectionKey } from "../../netlist/connection_key.js";
import { getNetGroupKey } from "../../layout/layoutTopology.js";
import { mergeCellTerminals, projectPrimaryBusPorts } from "./bus_port_bundling.js";
import { formatBusRange, formatTapRange, NETLIST_BUS_PROJECTION_VERSION } from "./bus_projection_policy.js";
import { sliceBusSpan } from "./bus_terminal_ranges.js";
import { fixedOutput, sourceIndex } from "./reconvergence_scope.js";

export const DEFAULT_HIERARCHY_OVERVIEW_LIMITS = Object.freeze({
  maximumGlueDepth: 6,
  maximumGlueVisits: 4096,
  maximumSummaryEdges: 2000
});

const SAMPLE_LIMIT = 32;
const OPERATION = "hierarchy.overview";
const childCounts = new WeakMap();
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const cellAnchor = node => node.kind === "cell" && node.referencedModuleName;
const primary = node => ["input", "output", "inout"].includes(node.kind);
const transparent = node => node.kind === "assign" || node.kind === "wiring";
const semanticKind = node => node.semanticGateKind ?? node.gateKind;
const tieCell = node => node.kind === "constant" || semanticKind(node) === "constant";
const unknownCell = node => node.kind === "cell" && !node.referencedModuleName && semanticKind(node) === "blackbox";
const unverifiedInterface = node => node.namingInference?.interface === "incompatible" ||
  node.operatorInfo?.recognized && node.operatorInfo.interfaceStatus !== "verified";

// The full-graph builder records only the effective, resolved module name.
export function hierarchyOverviewSubmoduleCount(fullGraph) {
  // A directory and a direct ROI may omit every child instance. Keep the
  // hierarchy entry point available from the Provider's own directory page.
  if (fullGraph.providerChildCount !== undefined) return fullGraph.providerChildCount;
  if (!childCounts.has(fullGraph)) {
    childCounts.set(fullGraph, fullGraph.nodes.reduce((count, node) => count + Number(Boolean(cellAnchor(node))), 0));
  }
  return childCounts.get(fullGraph);
}

export function createHierarchyOverview(fullGraph, { moduleLibrary, signal, limits: requestedLimits } = {}) {
  signal?.throwIfAborted();
  const limits = Object.fromEntries(Object.entries(DEFAULT_HIERARCHY_OVERVIEW_LIMITS).map(([name, fallback]) => {
    const value = requestedLimits?.[name];
    return [name, Number.isSafeInteger(value) && value >= 0 ? value : fallback];
  }));
  const definitions = indexDefinitions(moduleLibrary);
  const anchors = fullGraph.nodes.filter(node => primary(node) || cellAnchor(node) && definitions.get(node.referencedModuleName))
    .sort((a, b) => compareText(a.id, b.id));
  const hinstCount = anchors.filter(cellAnchor).length;
  const summaryStats = { hinstCount, visitedGlueNodes: 0, visits: 0, directEdges: 0, glueEdges: 0 };
  let exceeded = null, depthLimited = false;
  if (!hinstCount) return project([], [], [], { emptyReason: "no-submodules" });

  const { bundled, displayNodeIds } = projectPrimaryBusPorts(anchors);
  const terminalAliases = new Map();
  const anchorById = new Map(anchors.map(node => [node.id, bundled.get(node.id) || mergeCellTerminals(node, terminalAliases)]));
  const displayPin = (node, pin) => bundled.get(node.id)?.label || terminalAliases.get(connectionKey(node.id, pin)) || pin;
  const source = sourceIndex(fullGraph);
  const outgoing = new Map(), ports = new Map(), glueNodes = new Set();
  const summaries = new Map(), blackboxes = new Set(), unresolved = new Set();
  const lastSlots = new Map();
  const readSignals = createOverviewSignalReader(fullGraph, source.nodes);
  for (const anchor of anchors) {
    const levels = [[{ node: anchor, previous: null, first: null, drive: null, narrowest: null }]];
    for (let depth = 0; depth < levels.length && !exceeded; depth++) {
      for (let cursor = 0; cursor < levels[depth].length && !exceeded; cursor++) {
        const state = levels[depth][cursor];
        if (!outgoing.has(state.node.id)) {
          outgoing.set(state.node.id, [...(source.outgoing.get(state.node.id) || [])].sort(compareConnections));
        }
        for (const connection of outgoing.get(state.node.id)) {
          if (summaryStats.visits >= limits.maximumGlueVisits) {
            exceeded = "maximumGlueVisits";
            break;
          }
          if (summaryStats.visits++ % 128 === 0) signal?.throwIfAborted();
          const target = source.nodes.get(connection.target);
          if (!target || tieCell(target) && !anchorById.has(target.id) ||
              !canUse(state.node, connection.sourcePin, "output") ||
              !anchorById.has(state.node.id) && fixedOutput(state.node, rawPin(state.node, connection.sourcePin))) continue;
          if (unverifiedInterface(target)) {
            unresolved.add(target.id);
            continue;
          }
          if (unknownCell(target) || cellAnchor(target) && !anchorById.has(target.id)) {
            blackboxes.add(target.id);
            continue;
          }
          if (source.uncertain(connection) || !canUse(target, connection.targetPin, "input")) {
            unresolved.add(target.id);
            continue;
          }

          const edge = cellAnchor(target) ? selectChildInput(target, connection, state.joinInput) : connection;
          if (!edge) continue;
          const first = state.first || edge;
          const drive = transparent(state.node) ? state.drive : edge;
          const prior = transparent(state.node) ? state.narrowest : null;
          const narrowest = prior && edgeWidth(prior) <= edgeWidth(edge) ? prior : edge;
          if (anchorById.has(target.id)) {
            const kind = depth === 0 ? "direct" : "glue";
            const start = anchorById.get(anchor.id), endId = anchorById.get(target.id).id;
            const startPin = displayPin(anchor, first.sourcePin), endPin = displayPin(target, edge.targetPin);
            // Group slots of one formal input, never distinct inputs driven by the same port.
            const key = ["hierarchy-overview", kind, start.id, endId];
            const toChild = primary(anchor) && cellAnchor(target);
            if (toChild) key.push(rawPin(target, edge.targetPin));
            const id = key.map(encodeURIComponent).join(":");
            let summary = summaries.get(id);
            if (!summary) {
              if (summaries.size >= limits.maximumSummaryEdges) {
                exceeded = "maximumSummaryEdges";
                break;
              }
              summary = { id, kind, source: start.id, target: endId, pinPair: [startPin, endPin],
                targetPin: toChild ? endPin : null,
                inputBus: toChild && kind === "direct" && start.busWidth > 1 ? start.ref : null,
                minGlueDepth: depth, maxGlueDepth: depth, signals: new Map(), glueCells: new Set() };
              summaries.set(id, summary);
            }
            const driverPin = rawPin(source.nodes.get(drive.source), drive.sourcePin);
            addConnection(summary, startPin, endPin, depth, state, readSignals(drive, driverPin, edge, narrowest));
            continue;
          }
          if ((!transparent(target) && target.kind !== "cell") || containsNode(state, target.id)) continue;
          const nextDepth = depth + Number(!transparent(target));
          if (nextDepth > limits.maximumGlueDepth) {
            depthLimited = true;
            continue;
          }
          if (nextDepth > depth) glueNodes.add(target.id);
          (levels[nextDepth] ||= []).push({ node: target, previous: state, first, drive, narrowest,
            joinInput: target.signalJoin ? edge.signalSpan : null });
        }
      }
    }
    if (exceeded) break;
  }
  signal?.throwIfAborted();

  const edges = [...summaries.values()].map(summary => projectSummary(summary, fullGraph.signalConnections))
    .sort((a, b) => compareText(a.id, b.id));
  const diagnostics = [];
  summaryStats.visitedGlueNodes = glueNodes.size;
  summaryStats.directEdges = edges.filter(edge => edge.overviewSummary.kind === "direct").length;
  summaryStats.glueEdges = edges.length - summaryStats.directEdges;
  const limit = exceeded || (depthLimited ? "maximumGlueDepth" : null);
  if (limit) diagnostics.push(diagnostic("hierarchy.overview-truncated", "Hierarchy overview reached its traversal budget", {
    limit, budget: limits[limit], visitedGlueNodes: glueNodes.size, visits: summaryStats.visits,
    ...(exceeded && depthLimited ? { depthLimitReached: true } : {})
  }));
  if (blackboxes.size) diagnostics.push(diagnostic("hierarchy.overview-blackbox", "Some paths end at a cell without a verified definition", {
    boundaryCount: blackboxes.size, sampleNodeIds: [...blackboxes].sort(compareText).slice(0, SAMPLE_LIMIT)
  }));
  if (unresolved.size) diagnostics.push(diagnostic("hierarchy.overview-unresolved", "Some paths have unresolved interfaces, directions or drivers", {
    boundaryCount: unresolved.size, sampleNodeIds: [...unresolved].sort(compareText).slice(0, SAMPLE_LIMIT)
  }));
  const projectedAnchors = projectTargetLanes([...new Set(anchorById.values())]
    .map(node => projectAnchor(node, definitions)).sort((a, b) => compareText(a.id, b.id)), edges);
  const projection = displayNodeIds.size ? {
    busProjection: { version: NETLIST_BUS_PROJECTION_VERSION, displayNodeIds: Object.fromEntries(displayNodeIds), displayEdgeIds: {} }
  } : {};
  return project(projectedAnchors, edges, diagnostics, projection);

  function terminal(node, pin) {
    if (!ports.has(node.id)) ports.set(node.id, new Map((node.portDescriptors || []).map(port => [port.pin, port])));
    return ports.get(node.id).get(pin);
  }

  function selectChildInput(target, edge, joinInput) {
    const port = terminal(target, edge.targetPin);
    if (!truncatesToBit(port)) return edge;
    // Sequence positions follow the actual connection from left to right.
    // A lowered expression can already be scalar despite a wider evaluation.
    if (!lastSlots.has(target.id)) {
      const slots = new Map();
      for (const slot of target.pinEndpoints || []) {
        const previous = slots.get(slot.rawPin);
        if (!previous || slot.sequenceIndex > previous.sequenceIndex) slots.set(slot.rawPin, slot);
      }
      lastSlots.set(target.id, slots);
    }
    const last = lastSlots.get(target.id).get(port.rawPin);
    if (last && last.pin !== edge.targetPin) return null;
    const width = edgeWidth(edge);
    if (width === 1) return edge;
    const bit = sliceBusSpan(edge.signalSpan, width - 1, 1);
    if (!bit) {
      unresolved.add(target.id);
      return null;
    }
    // Only the incoming interval that supplied the retained bit survives a Join.
    if (joinInput?.signalId === bit.signalId &&
        (bit.left < Math.min(joinInput.left, joinInput.right) || bit.left > Math.max(joinInput.left, joinInput.right))) return null;
    return { ...edge, signalSpan: bit, busWidth: 1 };
  }

  function rawPin(node, pin) {
    return primary(node) ? node.ref?.parentName || node.ref?.name || pin : terminal(node, pin)?.rawPin || pin;
  }

  function canUse(node, pin, direction) {
    if (node.kind === "input") return direction === "output";
    if (node.kind === "output") return direction === "input";
    if (node.kind !== "cell") return true;
    const descriptor = terminal(node, pin);
    const rule = node.pinDirections?.[pin] || node.pinDirections?.[descriptor?.rawPin] || descriptor;
    if (!rule || ["power", "internal"].includes(rule.role) || rule.source === "fallback-guarantee" || descriptor?.connectionIssue) return false;
    return rule.direction === direction || rule.direction === "inout";
  }

  function diagnostic(code, message, context) {
    return { code, message, operation: OPERATION, severity: "warning", partial: true, outcome: "partial-result",
      moduleName: fullGraph.moduleName, hinstCount, ...context };
  }

  function project(nodes, edges, diagnostics, extras) {
    return { ...fullGraph, nodes, edges, ...extras, diagnostics: [...(fullGraph.diagnostics || []), ...diagnostics],
      stats: { ports: nodes.length - hinstCount, nets: edges.length, cells: hinstCount, assigns: 0 },
      view: { mode: "hierarchy-overview", summaryStats, truncated: Boolean(exceeded) || depthLimited, partial: diagnostics.length > 0 } };
  }
}

// Unlike one driver's shared trunk, different sources cannot share the same
// physical receiver track. Give each source tree its own contact on the same
// displayed terminal. The lane IDs belong only to the derived view.
function projectTargetLanes(nodes, edges) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const groups = new Map();
  for (const edge of edges) {
    const node = byId.get(edge.target);
    const terminal = node.kind === "output" ? node.label : edge.targetPin;
    if (!groups.has(node.id)) groups.set(node.id, new Map());
    const byPin = groups.get(node.id);
    if (!byPin.has(terminal)) byPin.set(terminal, new Map());
    const byTree = byPin.get(terminal);
    const key = getNetGroupKey(edge);
    if (!byTree.has(key)) byTree.set(key, []);
    byTree.get(key).push(edge);
  }
  return nodes.map(node => {
    const byPin = groups.get(node.id);
    if (!byPin || ![...byPin.values()].some(trees => trees.size > 1)) return node;
    const ports = node.portDescriptors?.length ? node.portDescriptors
      : [{ pin: node.label, rawPin: node.ref?.name, direction: "input", side: "left", busWidth: node.busWidth }];
    // Choose a namespace outside every existing pin or raw-pin name, even
    // when an escaped Verilog identifier looks like a synthetic lane ID.
    const lastName = ports.reduce((last, port) => {
      const name = port.rawPin > port.pin ? port.rawPin : port.pin;
      return name > last ? name : last;
    }, "");
    const prefix = `${lastName}:overview-lane:`;
    const portDescriptors = ports.flatMap(port => {
      const trees = byPin.get(port.pin);
      if (port.direction === "output" || !trees || trees.size < 2) return [port];
      return [...trees.entries()].sort(([a], [b]) => compareText(a, b)).map(([, group], index) => {
        const pin = index === 0 ? port.pin : `${prefix}${JSON.stringify([port.pin, index])}`;
        for (const edge of group) edge.targetPin = pin;
        return { ...port, pin, rawPin: port.rawPin || port.pin, terminalId: port.terminalId ?? port.pin,
          direction: index === 0 ? port.direction : "input" };
      });
    });
    return { ...node, portDescriptors };
  });
}

function compareConnections(a, b) {
  return compareText(a.target, b.target) || compareText(a.sourcePin, b.sourcePin) ||
    compareText(a.targetPin, b.targetPin) || compareText(a.net, b.net) ||
    (a.signalSpan?.left ?? 0) - (b.signalSpan?.left ?? 0) || (a.signalSpan?.right ?? 0) - (b.signalSpan?.right ?? 0);
}

function containsNode(state, id) {
  for (let current = state; current; current = current.previous) if (current.node.id === id) return true;
  return false;
}

function addConnection(summary, sourcePin, targetPin, depth, state, signals) {
  if (compareText(sourcePin, summary.pinPair[0]) < 0 ||
      sourcePin === summary.pinPair[0] && compareText(targetPin, summary.pinPair[1]) < 0) {
    summary.pinPair = [sourcePin, targetPin];
  }
  summary.minGlueDepth = Math.min(summary.minGlueDepth, depth);
  summary.maxGlueDepth = Math.max(summary.maxGlueDepth, depth);
  for (let current = state; current?.previous; current = current.previous) {
    if (!transparent(current.node)) summary.glueCells.add(current.node.id);
  }
  for (const { id, label, left, right } of signals) {
    if (!summary.signals.has(id)) summary.signals.set(id, { label, intervals: [] });
    const signal = summary.signals.get(id);
    if (compareText(label, signal.label) < 0) signal.label = label;
    signal.intervals.push([Math.min(left, right), Math.max(left, right)]);
  }
}

function projectSummary(summary, facts) {
  const { id, kind, source, target, minGlueDepth, maxGlueDepth, glueCells, pinPair, inputBus, targetPin } = summary;
  const signals = [...summary.signals].sort(([a], [b]) => compareText(a, b))
    .map(([signalId, signal]) => ({ id: signalId, label: signal.label, bitWidth: unionWidth(signal.intervals) }));
  const signalCount = signals.length;
  const bitWidth = signals.reduce((sum, signal) => sum + signal.bitWidth, 0);
  const widthLabel = `${bitWidth} ${bitWidth === 1 ? "bit" : "bits"}`;
  let label = widthLabel;
  if (kind === "glue") {
    label = `${signalCount} ${signalCount === 1 ? "signal" : "signals"} · ${widthLabel} · d${minGlueDepth}..${maxGlueDepth} glue levels`;
  } else if (inputBus && bitWidth === 1 && signals[0].id === facts?.signalIds?.[inputBus.name]) {
    const index = summary.signals.get(signals[0].id).intervals[0][0];
    // Use the same compact tap notation as Split. The full name can be
    // much longer than the branch between the trunk and the receiving pin.
    const tap = { rootDisplayName: inputBus.displayName, rootName: inputBus.name, left: index, right: index };
    label = formatTapRange(tap);
    signals[0].label = formatBusRange(tap);
  }
  // The layout key also includes the source node. Summaries starting at its
  // same physical pin share the departure track while retaining their IDs.
  const routingNet = `hierarchy-overview-pin:${encodeURIComponent(pinPair[0])}`;
  return { id, net: id, routingNet, source, target, sourcePin: pinPair[0], targetPin: pinPair[1], label, busWidth: bitWidth,
    overviewSummary: { kind, signalCount, bitWidth, signals, ...(targetPin && { targetPin }), minGlueDepth, maxGlueDepth,
      glueCellCount: glueCells.size, glueCellSampleIds: [...glueCells].sort(compareText).slice(0, SAMPLE_LIMIT) } };
}

function unionWidth(intervals) {
  let width = 0, high = -Infinity;
  for (const [left, right] of intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    if (right <= high) continue;
    width += right - Math.max(left, high + 1) + 1;
    high = right;
  }
  return width;
}

function edgeWidth(edge) {
  const width = edge.signalSpan?.width ?? edge.busWidth;
  return Number.isSafeInteger(width) && width > 0 ? width : 1;
}

function truncatesToBit(port) {
  return port?.direction === "input" && port.formalWidth === 1 && port.connectionConversion?.kind === "truncate";
}

function createOverviewSignalReader(graph, nodes) {
  const facts = graph.signalConnections;
  const aliases = new Map((graph.aliases || []).map(({ lhs, rhs }) => [lhs, rhs]));
  const scalarNames = new Map(), ranges = new Map(), sourceSlots = new Map();
  let query, origins, labels;
  function displayLabel(id) {
    if (!labels) {
      labels = new Map();
      for (const edge of graph.edges) {
        const span = edge.signalSpan;
        const key = span?.signalId || edge.net;
        const label = span ? span.rootDisplayName || span.rootName || key : edge.label || key;
        if (!labels.has(key) || compareText(label, labels.get(key)) < 0) labels.set(key, label);
      }
    }
    return labels.get(id) || id;
  }

  function scalarName(net) {
    if (scalarNames.has(net)) return scalarNames.get(net);
    const visited = new Set();
    let name = net;
    while (aliases.has(name) && !visited.has(name)) {
      visited.add(name);
      name = aliases.get(name);
    }
    for (const entry of visited) scalarNames.set(entry, name);
    return name;
  }
  return (drive, rawPin, last, narrowest) => {
    const span = last.signalSpan;
    const scalar = facts?.signalIds && Object.hasOwn(facts.signalIds, last.net)
      ? { signalId: facts.signalIds[last.net], left: 0, right: 0 } : null;
    const range = span || scalar;
    // A fully selected physical output slot already proves the source bits,
    // including folded aliases. Do not build every signal's interval index to
    // rediscover this fact for a bounded Overview traversal.
    if (!sourceSlots.has(drive.source)) {
      const slots = new Map();
      for (const endpoint of nodes.get(drive.source)?.pinEndpoints || []) {
        slots.set(endpoint.pin, slots.has(endpoint.pin) ? null : endpoint);
      }
      sourceSlots.set(drive.source, slots);
    }
    const slot = sourceSlots.get(drive.source).get(drive.sourcePin);
    const left = slot?.bitIndex ?? slot?.left, right = slot?.bitIndex ?? slot?.right;
    const signalId = slot?.rootName && Object.hasOwn(facts?.signalIds || {}, slot.rootName) ? facts.signalIds[slot.rootName] : null;
    if (typeof signalId === "string" && slot.rawPin === rawPin && !slot.unresolved && !slot.connectionRepetitions?.length &&
        Number.isSafeInteger(left) && Number.isSafeInteger(right) &&
        Math.abs(left - right) + 1 === slot.width && slot.width === edgeWidth(drive) && slot.width === edgeWidth(narrowest)) {
      return [{ id: signalId, label: displayLabel(signalId), left, right }];
    }
    if (drive === last && !drive.collapsedAliasNodeIds?.length && drive.collapsedAliasHead == null && range) {
      return [{ id: range.signalId, label: displayLabel(range.signalId), left: range.left, right: range.right }];
    }
    if (range && facts) {
      if (!query) {
        query = getSignalConnectionQuery(graph);
        origins = new Map((facts.drivers || []).map(record => [record.source?.signalId, record]));
      }
      const key = JSON.stringify([range.signalId, range.left, range.right]);
      if (!ranges.has(key)) {
        const drivers = new Map();
        for (const match of query.queryDrivers(range).matches) {
          const origin = origins.get(match.source.signalId);
          if (!origin || !match.endpoint?.nodeId) continue;
          const terminal = JSON.stringify([match.endpoint.nodeId, match.endpoint.rawPin]);
          if (!drivers.has(terminal)) drivers.set(terminal, []);
          const mapPosition = position => origin.left + Math.sign(origin.right - origin.left) * (position - origin.source.left);
          drivers.get(terminal).push({ id: origin.signalId, label: displayLabel(origin.signalId),
            left: mapPosition(match.source.left), right: mapPosition(match.source.right) });
        }
        ranges.set(key, drivers);
      }
      const evidence = ranges.get(key).get(JSON.stringify([drive.source, rawPin]));
      if (evidence?.length) return evidence;
    }
    const selected = narrowest.signalSpan || drive.signalSpan;
    if (selected) return [{ id: selected.signalId, label: selected.rootDisplayName || selected.rootName || selected.signalId,
      left: selected.left, right: selected.right }];
    const name = scalarName(drive.net);
    return [{ id: name, label: displayLabel(name), left: 0, right: edgeWidth(narrowest) - 1 }];
  };
}

function indexDefinitions(moduleLibrary) {
  const modules = moduleLibrary instanceof Map ? [...moduleLibrary.values()]
    : Array.isArray(moduleLibrary) ? moduleLibrary : moduleLibrary?.modules || [];
  const byName = new Map(), byFile = new Map(), scales = new Map();
  for (const module of modules) {
    byName.set(module.name, module);
    if (!module.sourceFile) continue;
    if (!byFile.has(module.sourceFile)) byFile.set(module.sourceFile, new Set());
    const names = byFile.get(module.sourceFile);
    names.add(module.name);
    if (module.originalName) names.add(module.originalName);
  }
  return {
    get: name => byName.get(name),
    scale(child) {
      if (!scales.has(child)) {
        const cells = child.cells || [], localNames = byFile.get(child.sourceFile);
        const hinstCount = cells.filter(cell => !cell.expressionOperator &&
          (localNames?.has(cell.type) || byName.has(cell.type))).length;
        scales.set(child, { leafCount: cells.length - hinstCount, hinstCount });
      }
      return scales.get(child);
    }
  };
}

function projectAnchor(node, definitions) {
  if (!cellAnchor(node)) return { ...node };
  const child = definitions.get(node.referencedModuleName);
  const { leafCount, hinstCount } = definitions.scale(child);
  const worstSlack = node.timing?.worstSlack;
  return { ...node, title: node.hasExplicitTitle ? node.title : node.referencedModuleDisplayName || child.displayName || child.name,
    portDescriptors: node.portDescriptors?.map(port => {
      if (!port.logicalPins && !truncatesToBit(port)) return port;
      return { ...port, ...(port.logicalPins && { terminalId: port.rawPin }), ...(truncatesToBit(port) && { busWidth: 1 }) };
    }),
    metadataText: `${leafCount} leaf · ${hinstCount} hinst`,
    hierarchySummary: { leafCount, hinstCount, ...(Number.isFinite(worstSlack) && { worstSlack }) } };
}
