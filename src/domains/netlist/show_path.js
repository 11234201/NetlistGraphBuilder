import { createPathIndex, checkPathBudget } from "../../analysis/path_query.js";
import { sourceIndex } from "./reconvergence_scope.js";
import { createGraphAliasIndex, expandGraphAliases } from "../../analysis/aliasNormalizer.js";
import { resolveCellConnectivity } from "../../infer/cell_connectivity.js";
import { getPinConnectionEndpoints, getPinConnectionIssue } from "../../netlist/pin_connections.js";
import { getSignalConnectionQuery } from "../../netlist/signal_connection_query.js";
import { findGraphNodesByName, resolveGraphSignalRange } from "./graph_object_refs.js";

const indexes = new WeakMap();
const pinId = (id, pin) => JSON.stringify(["pin", id, pin]);
export const netPathKey = (net) => JSON.stringify(["net", net]);
export const signalPathKey = ({ signalId, left, right }) => JSON.stringify(["signal", signalId, left, right]);

const boundaryReasons = {
  "ambiguous-pin-direction": "A connected pin has no usable direction in the current-level graph."
};

export function netlistPathIndex(graph) {
  if (indexes.has(graph)) return indexes.get(graph);
  checkPathBudget(graph.nodes.length + graph.edges.length);
  const source = sourceIndex(graph), vertices = new Map(), arcs = [], cuts = [], endpoints = new Map(), drivers = new Map();
  const dependencies = new Map();
  const addEndpoint = (key, label, kind, starts, ends = starts) =>
    endpoints.set(key, { key, label, kind, starts, ends });
  const addDriver = (net, id) => {
    if (!drivers.has(net)) drivers.set(net, new Set());
    drivers.get(net).add(id);
  };
  for (const node of graph.nodes) {
    const id = node.id, label = node.operatorInfo?.origin === "expression" ? node.label : node.ref?.instance || node.ref?.name || node.label || id;
    if (node.signalJoin) {
      const inputs = [], outputs = [];
      for (const port of node.portDescriptors) {
        const terminal = pinId(id, port.pin), output = port.direction === "output";
        vertices.set(terminal, { id: terminal, displayId: id, label: `${label}.${port.pin}`, boundary: "compact-join",
          ...(output ? { upstreamIssue: "compact-display-boundary", unknownIncoming: true,
            boundaryDiagnostic: { code: "compact-display-boundary", nodeId: id, reason: "The wide Join retains exact interval mappings but has no single resolved lane projection." } } : {}) });
        (output ? outputs : inputs).push(terminal);
        addEndpoint(terminal, `${label}.${port.pin}`, "pin", [terminal]);
      }
      // One shared wide terminal cannot prove input-lane membership. Keep the
      // exact positional data on signalJoin, and use coverage-only cuts here.
      for (const input of inputs) cuts.push({ source: input, target: outputs[0], issue: "compact-display-boundary" });
      addEndpoint(id, label, "wiring", outputs, inputs);
      checkPathBudget(vertices.size + arcs.length + cuts.length + endpoints.size);
      continue;
    }
    if (node.kind !== "cell") {
      vertices.set(id, { id, displayId: id, label, boundary: ["input", "output", "constant"].includes(node.kind) ? node.kind : null, issue: node.kind === "implicit" ? "missing-driver" :
        node.ref?.direction === "inout" ? "ambiguous-pin-direction" : null,
        ...(node.compactDisplayIssue ? { upstreamIssue: "compact-display-boundary", unknownIncoming: true,
          boundaryDiagnostic: { code: node.compactDisplayIssue, nodeId: id, reason: "The compact signal interval has incomplete driver coverage." } } : {}) });
      addEndpoint(id, label, node.kind, [id]);
      if (node.kind === "input") addDriver(node.ref.name, id);
      continue;
    }
    const inputPins = new Map(), outputPins = new Map();
    // Legacy projections omit connectionIssue metadata. Read the same source
    // connection facts without changing those graphs or their layout inputs.
    const resolvedRawPins = new Set((node.pinEndpoints || []).filter((pin) => !pin.unresolved).map((pin) => pin.rawPin));
    const connectionIssues = new Map((node.ref?.pins || []).filter((pin) => !resolvedRawPins.has(pin.pin))
      .map((pin) => [pin.pin, getPinConnectionIssue(pin)]));
    for (const port of node.portDescriptors || []) {
      if (["power", "internal"].includes(port.role)) continue;
      const pin = pinId(id, port.pin);
      if (vertices.has(pin)) continue;
      const input = source.canUse(node, port.pin, "input");
      const output = source.canUse(node, port.pin, "output");
      const name = label + "." + port.pin;
      const connectionIssue = port.connectionIssue || connectionIssues.get(port.rawPin || port.pin);
      const unsupported = connectionIssue === "unsupported-pin-expression" || connectionIssue === "invalid-output-connection";
      const unresolved = unsupported || connectionIssue === "vector-width-limit" || connectionIssue === "vector-range-invalid";
      const invalidConnection = input && connectionIssue || output && unresolved;
      vertices.set(pin, { id: pin, displayId: id, label: name,
        issue: input || output ? null : "ambiguous-pin-direction",
        ...(invalidConnection ? {
          ...(input ? { upstreamIssue: "unverified-cell-pins", unknownIncoming: unresolved }
            : { downstreamIssue: "unverified-cell-pins", unknownOutgoing: true }),
          boundaryDiagnostic: { code: "unverified-cell-pins", nodeId: id, label: name,
          cellType: node.ref?.type || node.subtitle, pin: port.pin, source: node.inferenceSource,
          reason: connectionIssue === "vector-width-limit" ? "The connection exceeds the bounded bit-detail budget."
            : connectionIssue === "vector-range-invalid" ? "The connection is outside its declared range."
            : unsupported ? `The ${input ? "input" : "output"} connection uses an unsupported expression.`
            : "The input pin is unconnected." } } : {}) });
      addEndpoint(pin, name, "pin", [pin]);
      if (input) inputPins.set(port.pin, pin);
      if (output) outputPins.set(port.pin, pin);
    }
    const connectivity = resolveCellConnectivity(node, {
      inputPins: [...inputPins.keys()], outputPins: [...outputPins.keys()]
    });
    for (const pin of [...inputPins.values(), ...outputPins.values()]) {
      vertices.get(pin).boundary = connectivity.boundary;
    }
    // Shared dependency arrays use one junction, keeping wide multi-output
    // gates linear in their pin count instead of building all input/output pairs.
    const groups = new Map();
    for (const [output, names] of connectivity.dependencies) {
      const pin = outputPins.get(output), vertex = vertices.get(pin);
      vertex.cost = Number(names.length > 0);
      vertex.boundary = names.length ? null : "source";
      let group = groups.get(names);
      if (!group) {
        const pins = names.map((name) => inputPins.get(name));
        const body = JSON.stringify(["gate", id, groups.size]);
        group = { pins, body }; groups.set(names, group);
        if (pins.length) {
          vertices.set(body, { id: body, label });
          for (const input of pins) arcs.push({ source: input, target: body });
        }
      }
      dependencies.set(pin, group.pins);
      if (names.length) arcs.push({ source: group.body, target: pin });
      checkPathBudget(vertices.size + arcs.length + cuts.length + endpoints.size);
    }
    if (connectivity.unresolvedPins.length) {
      // Cuts qualify coverage only; they never add an unproven path or level.
      const body = JSON.stringify(["uncertain", id]);
      vertices.set(body, { id: body, label });
      for (const input of inputPins.values()) cuts.push({ source: input, target: body });
      // Unknown-direction terminals can be either side of an unresolved
      // connection. These coverage-only arcs must also work when no output
      // direction is usable; they never become real path members or levels.
      for (const name of connectivity.unresolvedPins) cuts.push({ source: pinId(id, name), target: body });
      const uncertainPins = [...connectivity.unknownOutputs,
        ...connectivity.unresolvedPins.map((name) => [name, "ambiguous-pin-direction"])];
      for (const [name, code] of uncertainPins) {
        const pin = pinId(id, name), vertex = vertices.get(pin);
        vertex.upstreamIssue = code;
        // A known output may have incomplete upstream coverage, but its own
        // direction is valid. Attribute the diagnostic only to unresolved pins.
        if (!connectivity.unknownOutputs.has(name)) {
          vertex.boundaryDiagnostic = { code, nodeId: id, label: vertex.label, cellType: node.ref?.type || node.subtitle,
            pin: name, source: connectivity.source, reason: boundaryReasons[code] || code };
        }
        cuts.push({ source: body, target: pin, issue: code });
      }
    }
    const resolvedEndpoints = node.pinEndpoints === undefined
      ? (node.ref?.pins || []).flatMap(pin => getPinConnectionEndpoints(pin)) : node.pinEndpoints;
    for (const conn of resolvedEndpoints) {
      if (conn.unresolved) continue;
      if (source.canUse(node, conn.pin, "output")) addDriver(conn.name, pinId(id, conn.pin));
    }
    const outputs = [...outputPins.values()].sort(), inputs = [...inputPins.values()].sort();
    addEndpoint(id, label, "cell", outputs, outputs.length ? outputs : inputs);
    checkPathBudget(vertices.size + arcs.length + cuts.length + endpoints.size);
  }
  const constantNetCuts = new Map();
  for (const edge of graph.edges) {
    const driver = source.nodes.get(edge.source), load = source.nodes.get(edge.target);
    const from = driver.kind === "cell" || driver.signalJoin ? pinId(driver.id, edge.sourcePin) : driver.id;
    const to = load.kind === "cell" || load.signalJoin ? pinId(load.id, edge.targetPin) : load.id;
    if (!vertices.has(from) || !vertices.has(to)) continue;
    addDriver(edge.net, from);
    const issue = source.uncertain(edge) ? "multiple-drivers" : source.driverIssue(driver, edge.sourcePin)
      || (!source.canUse(load, edge.targetPin, "input") && "ambiguous-pin-direction");
    if (issue) {
      vertices.get(to).issue = issue;
      cuts.push({ source: from, target: to, issue });
      // An unknown terminal may drive an internal net, even if another cell
      // already drives it. Reuse that net connection for coverage only; known
      // primary inputs remain directional sources and cannot be driven back.
      const physicalDriver = driver.kind === "assign" ? source.nodes.get(source.aliasDrivers.get(driver.id)?.sourceId) : driver;
      const ambiguousAlias = driver.kind === "assign" && source.uncertain(edge);
      if ((ambiguousAlias || ["implicit", "cell"].includes(physicalDriver?.kind)) && load.kind === "cell" && !source.canUse(load, edge.targetPin, "input")) {
        cuts.push({ source: to, target: from, issue: "ambiguous-pin-direction" });
      } else if (physicalDriver?.kind === "constant" && edge.net !== physicalDriver.ref?.name &&
        load.kind === "cell" && !source.canUse(load, edge.targetPin, "input")) {
        // Literal values are shared across unrelated nets. Keep possible
        // reverse drive on this named net, never on the shared value vertex.
        if (!constantNetCuts.has(edge.net)) {
          const body = JSON.stringify(["uncertain-constant-net", edge.net]);
          constantNetCuts.set(edge.net, body);
          vertices.set(body, { id: body, label: edge.net });
        }
        cuts.push({ source: to, target: constantNetCuts.get(edge.net), issue: "ambiguous-pin-direction" });
      }
      continue;
    }
    arcs.push({ source: from, target: to, wire: edge.id });
  }
  // One extra pass connects each affected constant net to its actual loads.
  // Junctions keep multiple uncertain terminals and loads linear in wire count.
  if (constantNetCuts.size) for (const edge of graph.edges) {
    const body = constantNetCuts.get(edge.net);
    if (!body) continue;
    const load = source.nodes.get(edge.target);
    const to = load.kind === "cell" || load.signalJoin ? pinId(load.id, edge.targetPin) : load.id;
    if (vertices.has(to)) cuts.push({ source: body, target: to, issue: "ambiguous-pin-direction" });
  }
  // Folded assign names designate the same driver. Visible assign nodes
  // already have their own zero-cost connection.
  if (graph.aliases?.length) {
    const index = createGraphAliasIndex(graph, { foldedOnly: true }), seen = new Set();
    for (const name of index.keys()) {
      if (seen.has(name)) continue;
      const names = expandGraphAliases([name], index), pins = new Set();
      for (const alias of names) {
        seen.add(alias);
        for (const id of drivers.get(alias) || []) pins.add(id);
      }
      for (const alias of names) drivers.set(alias, pins);
    }
  }
  const endpointPins = new Map();
  for (const [net, pins] of drivers) {
    if (!endpointPins.has(pins)) endpointPins.set(pins, [...pins].sort());
    const key = netPathKey(net);
    addEndpoint(key, net, "net", endpointPins.get(pins));
    endpoints.get(key).copyName = net;
    if (pins.size > 1) endpoints.get(key).issue = "multiple-drivers";
    else if (constantNetCuts.has(net)) endpoints.get(key).issue = "ambiguous-pin-direction";
  }
  const topology = createPathIndex([...vertices.values()], arcs, endpoints, cuts, { cycleReason: "structural-cycle" });
  const signalQuery = getSignalConnectionQuery(graph), signalProofs = new Map(), signalBoundaries = new Map();
  const slot = endpoint => JSON.stringify([endpoint.nodeId, endpoint.rawPin || endpoint.pin]);
  if (signalQuery) {
    const physicalPins = new Map();
    for (const node of graph.nodes) for (const endpoint of node.pinEndpoints || []) {
      if (endpoint.unresolved) continue;
      const key = slot({ nodeId: node.id, rawPin: endpoint.rawPin });
      if (!physicalPins.has(key)) physicalPins.set(key, new Set());
      const id = node.kind === "cell" ? pinId(node.id, endpoint.pin) : node.id;
      if (vertices.has(id)) physicalPins.get(key).add(id);
    }
    for (const physical of signalQuery.physicalSlots) {
      const endpoint = physical.endpoint, key = slot(endpoint);
      const node = source.nodes.get(endpoint.nodeId), id = node?.kind === "cell" ? pinId(node.id, endpoint.pin) : node?.id;
      const targets = physicalPins.get(key) || new Set(vertices.has(id) ? [id] : []);
      signalBoundaries.set(key, { id: JSON.stringify(["signal-boundary", key]), targets: [...targets], nodeId: node?.id });
    }
  }
  const unknownBoundary = { id: JSON.stringify(["signal-boundary", null]), targets: [] };
  let boundaryTopology, boundaryTopologyKey;
  function preparePortEndpoint(key) {
    if (endpoints.has(key)) return;
    let value;
    try { value = JSON.parse(key); } catch { return; }
    if (!Array.isArray(value) || value.length !== 4 || value[0] !== "port" ||
        !["port", "input", "output"].includes(value[1])) return;
    const members = findGraphNodesByName(graph, value[1], value[2], value[3]);
    const ids = members.map(node => node.id).filter(id => vertices.has(id));
    if (!ids.length) return;
    checkPathBudget(vertices.size + arcs.length + cuts.length + endpoints.size + ids.length + 1);
    addEndpoint(key, value[2], value[1], ids);
    endpoints.get(key).copyName = value[2];
  }
  function resolveEndpoint(ref) {
    if (!ref) return null;
    const name = ref.localId || ref.name;
    if (ref.kind === "net") {
      const exact = netPathKey(name);
      if (endpoints.has(exact)) return exact;
      const range = signalQuery && resolveGraphSignalRange(graph, name);
      if (!range) return null;
      const key = signalPathKey(range);
      prepareSignalEndpoint(key);
      return endpoints.has(key) ? key : null;
    }
    const kind = ref.kind === "port" && ["input", "output"].includes(ref.direction) ? ref.direction : ref.kind;
    const members = findGraphNodesByName(graph, kind, name, ref.occurrencePath);
    if (members.length === 1) return endpoints.has(members[0].id) ? members[0].id : null;
    if (!members.length || !["port", "input", "output"].includes(ref.kind)) return null;
    const key = JSON.stringify(["port", members.every(node => node.kind === members[0].kind) ? members[0].kind : kind,
      name, ref.occurrencePath || null]);
    preparePortEndpoint(key);
    return endpoints.has(key) ? key : null;
  }
  function prepareSignalEndpoint(key) {
    if (endpoints.has(key) || !signalQuery) return;
    let value;
    try { value = JSON.parse(key); } catch { return; }
    if (!Array.isArray(value) || value.length !== 4 || value[0] !== "signal") return;
    const range = { signalId: value[1], left: value[2], right: value[3] };
    const result = signalQuery.queryDrivers(range), ids = new Set(), boundaries = new Map();
    for (const match of result.matches) {
      for (const endpoint of match.projections || []) {
        const node = source.nodes.get(endpoint.nodeId), id = node?.kind === "cell" ? pinId(node.id, endpoint.pin) : node?.id;
        if (vertices.has(id)) ids.add(id);
      }
      if (match.proof?.kind === "boundary") {
        const boundary = signalBoundaries.get(slot(match.endpoint || {})) || unknownBoundary;
        boundaries.set(boundary.id, boundary); ids.add(boundary.id);
      }
    }
    if (!ids.size) { boundaries.set(unknownBoundary.id, unknownBoundary); ids.add(unknownBoundary.id); }
    const partial = result.partial || boundaries.size > 0;
    checkPathBudget(vertices.size + arcs.length + cuts.length + endpoints.size + ids.size + 1);
    const label = `${range.signalId}[${range.left}:${range.right}]`;
    addEndpoint(key, label, "signal", [...ids].sort());
    endpoints.get(key).copyName = label;
    if (partial) endpoints.get(key).issue = "signal-range-boundary";
    else if (result.segments.some(segment => segment.count > 1)) endpoints.get(key).issue = "multiple-drivers";
    signalProofs.set(key, { range, result, boundaries });
  }
  function queryTopology(value) {
    const active = new Map();
    for (const key of [...(value?.starts || []), ...(value?.ends || [])]) {
      preparePortEndpoint(key);
      prepareSignalEndpoint(key);
      for (const [id, boundary] of signalProofs.get(key)?.boundaries || []) active.set(id, boundary);
    }
    if (!active.size) return topology.query(value);
    const key = JSON.stringify([...active.keys()].sort());
    if (key !== boundaryTopologyKey) {
      const addedVertices = [], addedCuts = [];
      for (const boundary of active.values()) {
        addedVertices.push({ id: boundary.id, label: "Unprojected signal interval", boundary: "signal-range",
          unknownIncoming: true, unknownOutgoing: true, upstreamIssue: "signal-range-boundary", downstreamIssue: "signal-range-boundary",
          boundaryDiagnostic: { code: "signal-range-boundary", nodeId: boundary.nodeId || null,
            reason: "The selected interval has no complete physical display slot." } });
        for (const target of boundary.targets) {
          addedCuts.push({ source: boundary.id, target, issue: "signal-range-boundary" },
            { source: target, target: boundary.id, issue: "signal-range-boundary" });
        }
      }
      boundaryTopology = createPathIndex([...vertices.values(), ...addedVertices], arcs, endpoints, [...cuts, ...addedCuts], { cycleReason: "structural-cycle" });
      boundaryTopologyKey = key;
    }
    return boundaryTopology.query(value);
  }
  let previous, cached;
  const index = { endpoints, resolveEndpoint, querySignal: range => signalQuery?.query(range) || null, query(value) {
    const path = queryTopology(value);
    if (!path || path === previous) return path ? cached : null;
    const searchKeys = new Set(), nets = new Set();
    for (const id of path.nodeIds) {
      const node = source.nodes.get(id);
      const kind = ["input", "output"].includes(node.kind) ? "port" : node.kind;
      searchKeys.add(JSON.stringify([kind, node.ref?.instance || node.ref?.name || node.label]));
    }
    const activePins = new Map();
    for (const [name, pins] of drivers) {
      if (!activePins.has(pins)) activePins.set(pins, endpointPins.get(pins).some((pin) => path.levels.has(pin)));
      if (activePins.get(pins)) {
        searchKeys.add(netPathKey(name)); nets.add(name);
      }
    }
    const usedDependencies = new Set(), sideInputPins = new Set();
    for (const id of path.levels.keys()) {
      const pins = dependencies.get(id);
      if (!pins || usedDependencies.has(pins)) continue;
      usedDependencies.add(pins);
      for (const pin of pins) sideInputPins.add(pin);
    }
    previous = path;
    const rangeProofs = [...new Set([...(value?.starts || []), ...(value?.ends || [])])]
      .filter(key => signalProofs.has(key)).map(key => ({ key, ...signalProofs.get(key).result }));
    cached = { ...path, searchKeys, nets, sideInputPins, ...(rangeProofs.length ? { signalRangeProofs: rangeProofs } : {}) };
    return cached;
  } };
  indexes.set(graph, index);
  return index;
}

export function addPathSideInputs(full, graph, path) {
  const visible = new Set(graph.nodes.map((n) => n.id));
  const nodes = [...graph.nodes], edges = [...graph.edges], boundaries = new Map();
  for (const edge of full.edges) {
    if (!visible.has(edge.target) || path.edgeIds.has(edge.id) || !path.sideInputPins.has(pinId(edge.target, edge.targetPin))) continue;
    const key = JSON.stringify([edge.source, edge.sourcePin, edge.net]);
    let id = boundaries.get(key);
    if (!id) {
      id = "path-input:" + key;
      boundaries.set(key, id);
      nodes.push({ id, kind: "focus-input", label: edge.label || edge.net, title: "PATH INPUT", subtitle: "Show Path boundary",
        boundaryDirection: "in", ref: { name: edge.net, displayName: edge.label || edge.net } });
    }
    edges.push({ ...edge, id: "path-input:" + edge.id, source: id, sourcePin: edge.net });
  }
  return { ...graph, nodes, edges };
}
