import { groupInspectorPins } from "./inspector_pin_groups.js";

// The query and its exact rows remain the contract for navigation and remote
// paging. Summaries and names below are a projection for one selected object.
export function projectConnectionInspection(inspection, { displaySegment = false, logical, displayGraph } = {}) {
  if (!inspection) return inspection;
  const physical = inspection.connections || [];
  const evidence = displaySegment ? logical : inspection;
  const counts = connectionCounts(evidence, displaySegment ? physical : null);
  const rows = (inspection.connectionSummaries ?? physical)
    .filter(row => row.endpoint?.kind !== "implicit")
    .map(row => presentRow(row, inspection, displaySegment));
  const expressionDrivers = displaySegment && counts.expressions ? expressionRows(evidence) : [];
  const summary = presentSummary(inspection, counts, displaySegment);
  const pinGroups = groupInspectorPins(inspection, rows, displayGraph);
  return { ...inspection, presentation: { summary, rows, expressionDrivers, counts, displaySegment, pinGroups } };
}

function connectionCounts(inspection, display) {
  const sources = new Set(), sinks = new Set(), expressions = new Set();
  let partial = !!inspection?.partial;
  for (const row of inspection?.connections || []) {
    const endpoint = row.endpoint;
    if (!endpoint?.nodeId || endpoint.kind === "implicit") continue;
    if (displayOnly(endpoint)) {
      partial = true;
      continue;
    }
    const port = endpoint.kind === "input" || endpoint.kind === "output";
    // A port declaration can have one node per bit. A pin can have several
    // disjoint ranges or repeated operands. Each role counts it just once.
    const key = JSON.stringify([endpoint.occurrencePath, endpoint.kind,
      port && endpoint.rawPin ? null : endpoint.nodeId, endpoint.rawPin || endpoint.pin]);
    if (row.pin === "load") sinks.add(key);
    if (row.pin === "driver") {
      sources.add(key);
      if (endpoint.origin === "expression") expressions.add(expressionKey(endpoint));
    }
  }
  const segments = inspection?.signalConnections?.drivers?.segments;
  const conflict = !!inspection?.driverConflict || !!segments?.some(segment => segment.driverCount > 1);
  const undriven = !partial && (segments ? segments.some(segment => segment.driverCount === 0) : !sources.size);
  // Display adjacency is already unique by node and physical pin. A Join
  // terminal belongs here even when it represents many logical sources.
  return {
    drivers: inspection ? sources.size : null, loads: inspection ? sinks.size : null,
    expressions: inspection ? expressions.size : null,
    segmentSources: display?.filter(row => row.pin === "driver").length,
    segmentSinks: display?.filter(row => row.pin === "load").length,
    partial, conflict, undriven
  };
}

function displayOnly(endpoint) {
  return ["wiring", "hub", "focus-input", "focus-output"].includes(endpoint?.kind);
}

function presentSummary(inspection, counts, display) {
  const summary = (inspection.displaySummary ?? inspection.summary ?? []).filter(([key]) => key !== "Name" && key !== "Label")
    .map(([key, value]) => key === "Width" && inspection.signal ? [key, widthLabel(inspection.signal.width)] : [key, value]);
  if (["port", "input", "output"].includes(inspection.kind)) {
    const declaration = inspection.portDirection || inspection.portKind || inspection.kind;
    return [["Kind", "port"], ["Direction", declaration],
      ...summary.filter(([key, value]) => key !== "Kind" && key !== "Direction" && value !== "-")];
  }
  // Overview and provider summaries can describe something other than a
  // queryable net. They don't have direct endpoint statistics to replace.
  if (inspection.kind !== "net" || (!display && !inspection.connections?.length &&
      !summary.some(([key]) => key === "Driver" || key === "Loads"))) return summary;
  const known = number => counts.partial ? number + " known" : number;
  const bus = inspection.busIdentity;
  const coverage = counts.partial ? "partial" : !counts.undriven ? "complete" : counts.drivers ? "partly undriven" : "undriven";
  if (display) return [
    ["Kind", bus?.kind || "Display segment"],
    ...(inspection.signal ? [["Width", widthLabel(inspection.signal.width)]] : []),
    ["Display sources", counts.segmentSources], ["Display sinks", counts.segmentSinks],
    ...(inspection.recordBudget ? [["Interval records", inspection.recordBudget.stage === "query"
      ? "Query limit reached" : "Collection limit reached"]] : []),
    ...(counts.expressions === null ? [] : [["Expression drivers", known(counts.expressions)], ["Coverage", coverage]]),
    ...(counts.conflict ? [["Driver conflict", "yes"]] : [])
  ];
  return [
    ...summary.filter(([key]) => !["Driver", "Loads", "Fanout", "Coverage"].includes(key))
      .map(row => row[0] === "Kind" && bus ? ["Kind", bus.kind] : row),
    ["Drivers", known(counts.drivers)], ["Loads", known(counts.loads)], ["Coverage", coverage],
    ...(counts.conflict ? [["Driver conflict", "yes"]] : [])
  ];
}

function widthLabel(width) {
  return Number.isSafeInteger(width) && width > 0 ? width + (width === 1 ? " bit" : " bits") : "Unknown";
}

function presentRow(row, inspection, display) {
  let result = presentPeers(row, inspection.portLabels);
  // Only a port summary can have port peers in its bit details. Cell
  // summaries can retain their existing, potentially large, mapping.
  if (row.bitDetails && !row.peerTargets?.length) {
    result = { ...result, bitDetails: row.bitDetails.map(detail => presentPeers(detail, inspection.portLabels)) };
  }
  if (display || displayOnly(row.endpoint)) {
    return { ...result, directionLabel: row.pin === "driver" ? "Display source" : "Display sink" };
  }
  if (["port", "input", "output"].includes(inspection.kind)) {
    if (row.undriven) return { ...result, directionLabel: "Undriven", peers: row.visible ? "No driver" : "Hidden in Whole" };
    return { ...result, directionLabel: row.direction === "output" ? "Drives" : "Driven by" };
  }
  return result;
}

function presentPeers(row, labels) {
  if (!labels || !row.peerTargets?.some(target => Object.hasOwn(labels, target.id))) return row;
  const peerTargets = [];
  for (const target of row.peerTargets) {
    const port = Object.hasOwn(labels, target.id) && labels[target.id];
    if (port?.kind === "implicit") continue;
    peerTargets.push(port ? { ...target, label: port.name, portKind: port.kind } : target);
  }
  return { ...row, peerTargets, peers: peerTargets.map(target => target.label).join(", ") || "-" };
}

function expressionKey(endpoint) {
  return JSON.stringify([endpoint.occurrencePath, endpoint.nodeId]);
}

function expressionRows(logical) {
  const groups = new Map();
  for (const row of logical.connectionSummaries ?? logical.connections) {
    if (row.pin !== "driver") continue;
    const endpoint = row.endpoint || logical.connections[row.sourceRows?.[0]]?.endpoint;
    if (endpoint?.origin !== "expression" || !row.peerTargets.some(target => target.id === endpoint.nodeId)) continue;
    const key = expressionKey(endpoint);
    if (!groups.has(key)) groups.set(key, { endpoint, rows: [] });
    groups.get(key).rows.push(row);
  }
  return [...groups.values()].map(({ endpoint, rows }) => {
    const [first] = rows;
    if (rows.length === 1 && first.peerTargets.length === 1) return first;
    // No single bit proves a terminal for the entire expression. Link the
    // node and preserve every independently proven mapping in the details.
    const name = endpoint.nodeLabel || endpoint.nodeId;
    const label = endpoint.rawPin ? name + "." + endpoint.rawPin : name;
    const { terminalId, signalRange, ...nodeTarget } = first.peerTargets.find(target => target.id === endpoint.nodeId);
    const peer = { ...nodeTarget, label };
    const bitDetails = rows.flatMap(row => row.bitDetails || [row]);
    const net = rows.length === 1 ? first.net : rows.length + " ranges";
    return { pin: "driver", direction: "output", net, netTarget: rows.length === 1 ? first.netTarget : null,
      peers: label, peerTargets: [peer], bitDetails };
  });
}
