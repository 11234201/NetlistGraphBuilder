import { createSignalIntervalIndex } from "./signal_interval_index.js";
import { connectionKey } from "./connection_key.js";

export const COMPACT_SIGNAL_DISPLAY_POLICY = Object.freeze({ maximumRecords: 100000, maximumFragments: 4096,
  maximumEdges: 16384, maximumQuerySteps: 200000, maximumDiagnostics: 64 });

export const compactSignalDisplayKey = (signalId, left, right) => left === right
  ? `${signalId}[${left}]` : `${signalId}[${left}:${right}]`;

// Transient graph-builder service. Queries use inclusive interval records and
// direct physical drivers; they never traverse aliases or expand vector bits.
export function createCompactSignalDisplayPlan(drivers, endpoints, signalIds, options = {}) {
  const policy = Object.fromEntries(Object.entries(COMPACT_SIGNAL_DISPLAY_POLICY).map(([key, maximum]) =>
    [key, Number.isSafeInteger(options[key]) && options[key] >= 0 ? Math.min(options[key], maximum) : maximum]));
  const records = [], fragments = new Map(), joins = new Map(), emittedEdges = new Set(), reported = new Set();
  const descriptorMaps = new Map();
  const getSignalId = options.getSignalId ?? (root => Object.hasOwn(signalIds || {}, root) ? signalIds[root] : null);
  let recordLimited = false, remainingSteps = policy.maximumQuerySteps;
  const limits = { records: 0, steps: 0, lookup: 0, fragments: 0, edges: 0 };
  for (const [net, terminals] of drivers) {
    const endpoint = endpoints.get(net), interval = rangeFor(endpoint, getSignalId);
    if (!interval || endpoint.unresolved || endpoint.literal) continue;
    for (const terminal of terminals) {
      if (records.length >= policy.maximumRecords) { recordLimited = true; break; }
      records.push({ id: JSON.stringify([net, terminal.nodeId, terminal.pin]), ...interval,
        source: { signalId: JSON.stringify([terminal.nodeId, terminal.pin, net]), left: 0, right: width(interval) - 1 },
        endpoint: { ...terminal, unverified: !usableDriver(terminal), driverRange: interval, driverNet: net,
          rootName: endpoint.rootName, rootDisplayName: endpoint.rootDisplayName || endpoint.rootName,
          driverDisplayName: endpoint.displayName || endpoint.rootDisplayName || endpoint.rootName, escapedRoot: Boolean(endpoint.escapedRoot) } });
    }
    if (recordLimited) break;
  }
  const index = createSignalIntervalIndex({ drivers: recordLimited ? [] : records });

  function usableDriver(terminal) {
    if (!options.nodesById) return true;
    const node = options.nodesById.get(terminal.nodeId);
    if (!node || node.ref?.direction === "inout") return false;
    if (node.kind !== "cell") return node.kind === "input" || node.kind === "assign";
    let rule = node.pinDirections?.[terminal.pin];
    if (!rule) {
      if (!descriptorMaps.has(node.id)) descriptorMaps.set(node.id, new Map((node.portDescriptors || []).map(port => [port.pin, port])));
      const descriptor = descriptorMaps.get(node.id).get(terminal.pin);
      rule = node.pinDirections?.[descriptor?.rawPin] || descriptor;
    }
    return rule?.direction === "output" && rule.source !== "fallback-guarantee";
  }

  function connect(endpoint, loads, { exactDriver = false } = {}) {
    if (!(endpoint?.compactRange || endpoint?.materializationLimited) || endpoint.unresolved) return { handled: false };
    const interval = rangeFor(endpoint, getSignalId);
    if (!interval) return { handled: false };
    const diagnostics = [], nodes = [], edges = [], terminalWidths = [];
    function partial(code, reason, limit) {
      if (limit) limits[limit]++;
      const key = connectionKey(code, interval.signalId, interval.left, interval.right);
      if (!reported.has(key) && reported.size < policy.maximumDiagnostics) {
        reported.add(key);
        diagnostics.push({ code, operation: "netlist.compact-display", severity: "warning", partial: true,
          signal: interval.signalId, rangeLeft: interval.left, rangeRight: interval.right,
          ...(limit && { reason: limit }), ...(endpoint.span ? { span: endpoint.span } : {}), message: reason });
      }
      return { handled: true, partial: true, nodes: [], edges: [], terminalWidths: [], diagnostics };
    }
    if (recordLimited || remainingSteps < 1) return partial("compact-display-budget", "Compact connection display budget exceeded",
      recordLimited ? "records" : "steps");
    const result = index.queryDirect(interval, { maximumQuerySteps: Math.min(50000, remainingSteps) });
    remainingSteps -= result.stats.steps;
    if (result.partial) return partial("compact-display-budget", "Compact driver lookup could not finish within its budget", "lookup");
    if (result.segments.some(segment => segment.count > 1)) return partial("compact-display-source-ambiguous", "The selected interval has more than one physical driver");
    if (result.matches.some(match => match.endpoint.unverified)) return partial("compact-display-source-partial", "The selected interval has no verified output direction");
    if (!result.matches.length || result.segments.some(segment => segment.count !== 1)) {
      return partial("compact-display-source-partial", "The selected interval has no complete physical driver coverage");
    }
    if (exactDriver) return { handled: false };
    const plans = result.matches.map(match => {
      const source = match.endpoint, selected = { ...interval, ...match.requested };
      const needsSlice = selected.left !== source.driverRange.left || selected.right !== source.driverRange.right;
      const key = needsSlice && JSON.stringify([source.nodeId, source.pin, interval.signalId, selected.left, selected.right]);
      const id = needsSlice && `compact-slice:${key}`;
      const proof = { kind: "interval-slice", signalId: interval.signalId, left: selected.left, right: selected.right,
        driverRange: { ...source.driverRange }, sourcePositions: { ...match.source } };
      return { source, selected, key, id, proof, needsSlice };
    });
    const needsJoin = plans.length > 1;
    const joinKey = needsJoin && JSON.stringify([interval.signalId, interval.left, interval.right]);
    const joinId = needsJoin && `compact-join:${joinKey}`, newJoin = needsJoin && !joins.has(joinKey);
    const newFragments = plans.filter(plan => plan.needsSlice && !fragments.has(plan.key));
    const estimatedEdges = newFragments.length + (needsJoin ? (newJoin ? plans.length : 0) + loads.length : loads.length);
    const fragmentLimit = fragments.size + joins.size + newFragments.length + Number(newJoin) > policy.maximumFragments;
    if (fragmentLimit || emittedEdges.size + estimatedEdges > policy.maximumEdges) {
      return partial("compact-display-budget", "Compact fragment or display edge budget exceeded", fragmentLimit ? "fragments" : "edges");
    }
    const connections = plans.map((plan, index) => ({ inputPin: String(index + 1), outputPin: "Z",
      ...plan.selected, width: width(plan.selected), position: Math.abs(plan.selected.left - interval.left), sourcePositions: plan.proof.sourcePositions }));
    const joinProof = { kind: "interval-join", ...interval, width: endpoint.width, connections };
    if (newJoin) {
      joins.set(joinKey, joinId);
      nodes.push({ id: joinId, kind: "wiring", gateKind: "join", title: "JOIN", label: endpoint.displayName,
        busWidth: endpoint.width, signalJoin: joinProof, ref: { name: endpoint.name, displayName: endpoint.displayName },
        portDescriptors: [...connections.map(connection => ({ pin: connection.inputPin, direction: "input", side: "left", busWidth: connection.width })),
          { pin: "Z", direction: "output", side: "right", busWidth: endpoint.width }] });
    }
    for (const [planIndex, { source, selected, key, id, proof, needsSlice }] of plans.entries()) {
      const selectedWidth = width(selected), sourceWidth = width(source.driverRange);
      const net = compactSignalDisplayKey(interval.signalId, selected.left, selected.right);
      if (needsSlice && !fragments.has(key)) {
        fragments.set(key, id);
        nodes.push({ id, kind: "wiring", gateKind: "split", title: "SLICE", label: displayRange(source, selected),
          busWidth: selectedWidth, signalFragment: proof,
          ref: { name: net, displayName: displayRange(source, selected) },
          portDescriptors: [{ pin: "I", direction: "input", side: "left", busWidth: sourceWidth },
            { pin: "Z", direction: "output", side: "right", busWidth: selectedWidth }] });
        addEdge({ id: `compact-trunk:${key}`, source: source.nodeId, sourcePin: source.pin, target: id, targetPin: "I",
          net: source.driverNet, label: source.driverDisplayName, busWidth: sourceWidth,
          signalSpan: { ...source.driverRange, rootName: source.rootName, rootDisplayName: source.rootDisplayName, width: sourceWidth }, compactDisplayProof: proof });
      }
      terminalWidths.push({ nodeId: source.nodeId, pin: source.pin, width: sourceWidth });
      const from = needsSlice ? id : source.nodeId, fromPin = needsSlice ? "Z" : source.pin;
      const targets = needsJoin ? newJoin ? [{ nodeId: joinId, pin: String(planIndex + 1) }] : [] : loads;
      for (const load of targets) {
        const edgeKey = JSON.stringify([from, fromPin, load.nodeId, load.pin]);
        addEdge({ id: `compact-branch:${edgeKey}`, source: from, sourcePin: fromPin, target: load.nodeId, targetPin: load.pin,
          net: needsSlice ? net : source.driverNet, label: displayRange(source, selected), busWidth: selectedWidth,
          signalSpan: { ...selected, rootName: source.rootName, rootDisplayName: source.rootDisplayName, width: selectedWidth }, compactDisplayProof: proof });
        terminalWidths.push({ nodeId: load.nodeId, pin: load.pin, width: needsJoin ? selectedWidth : endpoint.width });
      }
    }
    if (needsJoin) for (const load of loads) {
      const edgeKey = JSON.stringify([joinId, load.nodeId, load.pin]);
      addEdge({ id: `compact-join-output:${edgeKey}`, source: joinId, sourcePin: "Z", target: load.nodeId, targetPin: load.pin,
        net: endpoint.name, label: endpoint.displayName, busWidth: endpoint.width,
        signalSpan: { ...interval, rootName: endpoint.rootName, rootDisplayName: endpoint.rootDisplayName, width: endpoint.width }, compactDisplayProof: joinProof });
      terminalWidths.push({ nodeId: load.nodeId, pin: load.pin, width: endpoint.width });
    }
    return { handled: true, partial: false, nodes, edges, terminalWidths, diagnostics };

    function addEdge(edge) {
      if (emittedEdges.has(edge.id)) return;
      emittedEdges.add(edge.id); edges.push(edge);
    }
  }
  return Object.freeze({ connect,
    connectAll(requests) {
      return [...requests].sort((a, b) => a.net < b.net ? -1 : a.net > b.net ? 1 : 0).map(request => ({ request,
        planned: connect(request.endpoint, request.loads.toSorted((a, b) => a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : a.pin < b.pin ? -1 : a.pin > b.pin ? 1 : 0),
          { exactDriver: request.exactDriver }) }));
    }, stats: () => ({ records: records.length, fragments: fragments.size + joins.size, slices: fragments.size, joins: joins.size,
    edges: emittedEdges.size, querySteps: policy.maximumQuerySteps - remainingSteps, materializedBits: 0,
    ...(Object.values(limits).some(Boolean) && { limits: { ...limits } }) }) });
}

function rangeFor(endpoint, getSignalId) {
  if (!endpoint?.rootName) return null;
  const left = endpoint.bitIndex ?? endpoint.left, right = endpoint.bitIndex ?? endpoint.right;
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right) || !Number.isSafeInteger(Math.abs(left - right) + 1)) return null;
  const signalId = getSignalId(endpoint.rootName);
  return signalId ? { signalId, left, right } : null;
}
function width(interval) { return Math.abs(interval.left - interval.right) + 1; }
function displayRange(source, selected) {
  return `${source.rootDisplayName}${source.escapedRoot ? " " : ""}[${selected.left === selected.right ? selected.left : `${selected.left}:${selected.right}`}]`;
}
