import { createPathIndex, checkPathBudget } from "../../analysis/path_query.js";
import { sourceIndex } from "./reconvergence_scope.js";
import { createGraphAliasIndex, expandGraphAliases } from "../../analysis/aliasNormalizer.js";
import { resolveCellConnectivity } from "../../infer/cell_connectivity.js";
import { getPinConnectionEndpoints } from "../../netlist/pin_connections.js";

const indexes = new WeakMap();
const pinId = (id, pin) => JSON.stringify(["pin", id, pin]);
export const netPathKey = (net) => JSON.stringify(["net", net]);

const boundaryReasons = {
  "unknown-cell-function": "No verified combinational dependency is available for this cell.",
  "unverified-cell-pins": "The connected pins do not match a verified combinational cell interface.",
  "unsupported-library-cell": "The library cell does not provide supported combinational dependencies.",
  "unknown-output-function": "The output function is missing or unsupported; its input dependencies are unknown."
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
    const id = node.id, label = node.ref?.instance || node.ref?.name || node.label || id;
    if (node.kind !== "cell") {
      vertices.set(id, { id, displayId: id, label, boundary: ["input", "output", "constant"].includes(node.kind) ? node.kind : null, issue: node.kind === "implicit" ? "missing-driver" :
        node.ref?.direction === "inout" ? "ambiguous-pin-direction" : null });
      addEndpoint(id, label, node.kind, [id]);
      if (node.kind === "input") addDriver(node.ref.name, id);
      continue;
    }
    const inputPins = new Map(), outputPins = new Map();
    for (const port of node.portDescriptors || []) {
      if (["power", "internal"].includes(port.role)) continue;
      const pin = pinId(id, port.pin);
      if (vertices.has(pin)) continue;
      const input = source.canUse(node, port.pin, "input");
      const output = source.canUse(node, port.pin, "output");
      const name = label + "." + port.pin;
      const connectionIssue = input && port.connectionIssue;
      vertices.set(pin, { id: pin, displayId: id, label: name,
        issue: input || output ? null : "ambiguous-pin-direction",
        ...(connectionIssue ? { upstreamIssue: "unverified-cell-pins", boundaryDiagnostic: { code: "unverified-cell-pins", nodeId: id, label: name,
          cellType: node.ref?.type || node.subtitle, pin: port.pin, source: node.inferenceSource,
          reason: connectionIssue === "unsupported-pin-expression" ? "The input connection uses an unsupported expression."
            : "The required input pin is unconnected." } } : {}) });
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
      vertex.boundary = names.length ? null : "constant";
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
    if (connectivity.unknownOutputs.size) {
      // Cuts qualify coverage only; they never add an unproven path or level.
      const body = JSON.stringify(["uncertain", id]);
      vertices.set(body, { id: body, label });
      for (const input of inputPins.values()) cuts.push({ source: input, target: body });
      for (const [output, code] of connectivity.unknownOutputs) {
        const pin = outputPins.get(output), vertex = vertices.get(pin);
        vertex.upstreamIssue = code;
        vertex.boundaryDiagnostic = { code, nodeId: id, label: vertex.label, cellType: node.ref?.type || node.subtitle,
          pin: output, source: connectivity.source, reason: boundaryReasons[code] || code };
        cuts.push({ source: body, target: pin, issue: code });
      }
    }
    for (const pin of node.ref?.pins || []) for (const conn of getPinConnectionEndpoints(pin)) {
      if (source.canUse(node, conn.pin, "output")) addDriver(conn.name, pinId(id, conn.pin));
    }
    const outputs = [...outputPins.values()].sort(), inputs = [...inputPins.values()].sort();
    addEndpoint(id, label, connectivity.combinational ? "cell" : node.gateKind || "boundary",
      outputs, connectivity.combinational ? outputs : inputs);
    checkPathBudget(vertices.size + arcs.length + cuts.length + endpoints.size);
  }
  for (const edge of graph.edges) {
    const driver = source.nodes.get(edge.source), load = source.nodes.get(edge.target);
    const from = driver.kind === "cell" ? pinId(driver.id, edge.sourcePin) : driver.id;
    const to = load.kind === "cell" ? pinId(load.id, edge.targetPin) : load.id;
    if (!vertices.has(from) || !vertices.has(to)) continue;
    addDriver(edge.net, from);
    const issue = source.uncertain(edge) ? "multiple-drivers" : source.driverIssue(driver, edge.sourcePin)
      || (!source.canUse(load, edge.targetPin, "input") && "ambiguous-pin-direction");
    if (issue) {
      vertices.get(to).issue = issue;
      cuts.push({ source: from, target: to, issue });
      continue;
    }
    arcs.push({ source: from, target: to, wire: edge.id });
  }
  // Folded assign names designate the same driver. Visible assign nodes
  // already have their own zero-cost connection.
  if (graph.aliases?.length) {
    const index = createGraphAliasIndex(graph), seen = new Set();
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
  }
  const topology = createPathIndex([...vertices.values()], arcs, endpoints, cuts);
  let previous, cached;
  const index = { endpoints, query(value) {
    const path = topology.query(value);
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
    cached = { ...path, searchKeys, nets, sideInputPins };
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
