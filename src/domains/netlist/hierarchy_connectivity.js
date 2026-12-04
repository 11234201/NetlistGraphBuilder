import { PriorityQueue } from "../../foundation/priority_queue.js";
import { inferCellKind } from "../../infer/defaultCellRules.js";
import { builtinCellTitle } from "../../infer/builtin_cells.js";
import { createModuleConnectionResolver } from "../../netlist/connection_resolver.js";

import { resolveCellSemantics } from "../../infer/cell_semantics.js";

export const DEFAULT_HIERARCHY_CONE_LIMITS = Object.freeze({
  faninDepth: 3,
  fanoutDepth: 3,
  maximumVisibleNodes: 512,
  maximumFrontier: 1024
});

/**
 * Builds immutable, local connectivity templates. Templates intentionally keep
 * parser objects out of the query result; a query only exposes canonical names
 * and occurrence paths.
 */
export function buildModuleConnectivityTemplates(design, options = {}) {
  const modules = [...(design?.modules || [])];
  const moduleByName = new Map(modules.map((module) => [module.name, module]));
  const sameSourceMap = buildSameSourceModuleMap(modules);
  const templates = new Map();

  for (const module of modules.toSorted(compareNamed)) {
    templates.set(module.name, createModuleConnectivityTemplate(module, moduleByName, options, sameSourceMap));
  }
  return templates;
}

function buildSameSourceModuleMap(modules) {
  const map = new Map();
  for (const module of modules) {
    if (!module?.sourceFile) continue;
    const rawName = module.originalName || module.name;
    map.set(`${module.sourceFile}::${rawName}`, module);
    map.set(`${module.sourceFile}::${module.name}`, module);
  }
  return map;
}

export function createModuleConnectivityTemplate(module, moduleByName = new Map(), options = {}, sameSourceMap = null) {
  const resolver = createModuleConnectionResolver(module);
  const ports = [...(module?.ports || [])].toSorted(compareNamed).map((port) => ({
    name: port.name,
    displayName: port.displayName || port.name,
    direction: normalizeDirection(port.direction),
    range: port.range ? { ...port.range } : null
  }));
  const portByName = new Map(ports.map((port) => [port.name, port]));
  const portEndpoints = (module.ports || []).flatMap(port => resolver.getPortEndpoints(port));
  const portNetNames = new Map();
  const signalNetNames = new Map();
  const rememberReference = reference => {
    if (!reference?.name || reference.unresolved) return;
    const root = reference.rootName || reference.name;
    if (!signalNetNames.has(root)) signalNetNames.set(root, new Set());
    signalNetNames.get(root).add(reference.name);
  };
  for (const endpoint of portEndpoints) {
    rememberReference(endpoint);
    const root = endpoint.parentName || endpoint.rootName || endpoint.name;
    if (!portNetNames.has(root)) portNetNames.set(root, []);
    if (!endpoint.unresolved) portNetNames.get(root).push(endpoint.name);
    if (!portByName.has(endpoint.name)) portByName.set(endpoint.name, endpoint);
  }
  const childPorts = new Map();
  const childResolvers = new Map();
  const netRanges = new Map((module?.nets || []).filter((net) => net.range).map((net) => [net.name, net.range]));
  const cells = [...(module?.cells || [])].toSorted(compareNamed).map((cell) => {
    const childModule = (module?.sourceFile && sameSourceMap?.get(`${module.sourceFile}::${cell.type}`))
      || moduleByName.get(cell.type) || null;
    if (childModule && !childPorts.has(childModule)) {
      childPorts.set(childModule, new Map(childModule.ports.map((port) => [port.name, port])));
      childResolvers.set(childModule, createModuleConnectionResolver(childModule));
    }
    const semantics = resolveCellSemantics(cell, { ...options, moduleDefinition: childModule, netRanges,
      getPinWidth: pin => resolver.getPinWidth(pin),
      overrides: options.graphOverrides?.cellPinDirections?.[cell.instance] || {} });
    const pins = [...(cell.pins || [])].flatMap((pin) => {
      const pinName = pin.pin;
      if (["power", "internal"].includes(semantics.pinDirections[pin.pinDisplayName || pinName]?.role)) return [];
      const childPort = childPorts.get(childModule)?.get(pinName);
      const direction = normalizeDirection(semantics.pinDirections[pin.pinDisplayName || pinName]?.direction);
      const references = resolver.getPinEndpoints(pin);
      references.forEach(rememberReference);
      const childReferences = childPort ? childResolvers.get(childModule).getPortEndpoints(childPort) : [];
      return (references.length ? references : [{ name: "", displayName: "" }]).map((reference) => ({
        name: pinName,
        rawName: pinName,
        displayName: pin.pinDisplayName || pinName,
        slot: reference.pin || pin.pinDisplayName || pinName,
        net: reference.unresolved ? "" : reference.name,
        netDisplayName: reference.displayName,
        direction,
        childPortName: childPort?.name || null,
        childNet: childReferences.length === references.length &&
          childReferences[reference.sequenceIndex ?? 0]?.width === reference.width &&
          !childReferences[reference.sequenceIndex ?? 0]?.unresolved
          ? childReferences[reference.sequenceIndex ?? 0]?.name || null : null,
        unresolved: Boolean(reference.unresolved)
      }));
    }).toSorted((left, right) => compareNamed(left, right) || compareValues(left.net, right.net));
    return {
      instance: cell.instance,
      displayName: cell.instanceDisplayName || cell.instance,
      type: cell.type,
      childModuleName: childModule?.name || null,
      semantics: Object.freeze({ ...semantics.kind, ...(semantics.builtinCell && semantics.kind.source === "builtin"
        ? { category: semantics.builtinCell.category, title: builtinCellTitle(semantics.builtinCell) } : {}) }),
      pins
    };
  });
  const cellByInstance = new Map(cells.map((cell) => [cell.instance, cell]));
  const connections = new Map();
  const ensureNet = (net) => {
    if (!net) return null;
    if (!connections.has(net)) connections.set(net, { drivers: [], loads: [] });
    return connections.get(net);
  };
  const addConnection = (net, direction, endpoint) => {
    const connection = ensureNet(net);
    if (!connection || direction === "unknown") return;
    const collection = direction === "output" ? connection.drivers : connection.loads;
    collection.push(endpoint);
    if (direction === "inout") {
      connection.drivers.push(endpoint);
      connection.loads.push(endpoint);
    }
  };

  for (const port of portEndpoints) {
    if (port.unresolved) continue;
    const endpoint = {
      kind: "port",
      localId: port.name,
      terminalId: port.name,
      direction: port.direction
    };
    // A module input drives its local net; a module output loads it. This is
    // the inverse of a cell pin's direction from the containing module's view.
    if (port.direction === "input") addConnection(port.name, "output", endpoint);
    else if (port.direction === "output") addConnection(port.name, "input", endpoint);
    else addConnection(port.name, "inout", endpoint);
  }

  for (const cell of cells) {
    for (const pin of cell.pins) {
      addConnection(pin.net, pin.direction, {
        kind: "cell",
        localId: cell.instance,
        terminalId: pin.slot || pin.name,
        pin: pin.name,
        slot: pin.slot || pin.name,
        direction: pin.direction,
        childModuleName: cell.childModuleName,
        childPortName: pin.childPortName,
        childNet: pin.childNet
      });
    }
  }

  for (const assign of [...(module?.assigns || [])].toSorted((left, right) =>
    compareValues(`${left.lhs}:${left.rhs}`, `${right.lhs}:${right.rhs}`)
  )) {
    const pairs = resolver.getAssignEndpoints(assign);
    for (const [index, pair] of pairs.entries()) {
      if (!pair.lhs || !pair.rhs || pair.unresolved || pair.lhs.unresolved || pair.rhs.unresolved) continue;
      rememberReference(pair.lhs); rememberReference(pair.rhs);
      const sourceId = `${assign.lhs}:${assign.rhs}`;
      const localId = pairs.length === 1 ? sourceId : `${sourceId}:${pair.lhs.name}:${pair.rhs.name}:${index}`;
      addConnection(pair.rhs.name, "input", {
        kind: "assign", localId, terminalId: "I", direction: "input", aliasNet: pair.lhs.name
      });
      addConnection(pair.lhs.name, "output", {
        kind: "assign", localId, terminalId: "Z", direction: "output", aliasNet: pair.rhs.name
      });
    }
  }

  const normalizedConnections = new Map();
  for (const net of [...connections.keys()].toSorted(compareValues)) {
    const connection = connections.get(net);
    normalizedConnections.set(net, Object.freeze({
      drivers: Object.freeze(uniqueEndpoints(connection.drivers)),
      loads: Object.freeze(uniqueEndpoints(connection.loads))
    }));
  }

  return Object.freeze({
    moduleName: module.name,
    moduleDisplayName: module.displayName || module.name,
    ports: Object.freeze(ports.map((port) => Object.freeze(port))),
    portEndpoints: Object.freeze(portEndpoints.map(port => Object.freeze({ ...port }))),
    portNetNames,
    signalNetNames,
    portByName,
    cells: Object.freeze(cells.map((cell) => Object.freeze({
      ...cell,
      pins: Object.freeze(cell.pins.map((pin) => Object.freeze(pin)))
    }))),
    cellByInstance,
    nets: Object.freeze([...normalizedConnections.keys()]),
    connections: normalizedConnections,
    diagnostics: Object.freeze([...resolver.diagnostics])
  });
}

/**
 * Traverses a cell/net/port without flattening the design. Crossing a module
 * port and its hinst terminal costs zero logical depth; visiting a real logic
 * cell costs one. The result is suitable for a later graph projection and is
 * deliberately independent from parser array order.
 */
export function analyzeHierarchicalCone(design, root, options = {}) {
  const templates = options.templates || buildModuleConnectivityTemplates(design, options);
  const limits = normalizeLimits(options);
  const rootModuleName = root?.rootModuleName || root?.moduleName;
  const rootPath = normalizeOccurrencePath(root?.occurrencePath);
  const context = resolveOccurrenceContext(templates, rootModuleName, rootPath);
  const result = createResult(root, rootModuleName, rootPath, limits);
  if (!context) {
    result.diagnostics.push(diagnostic("missing-occurrence", `Unknown occurrence ${rootModuleName || "-"}`));
    return finalizeResult(result);
  }
  result.diagnostics.push(...(context.template.diagnostics || []));
  if (root?.moduleName && root.moduleName !== context.moduleName) {
    result.diagnostics.push(diagnostic("occurrence-module-mismatch", `${root.moduleName} at ${rootPath.join("/") || "$"}`));
    return finalizeResult(result);
  }

  const directions = normalizeDirections(options.direction);
  const queues = new PriorityQueue(compareStates);
  seedRoot(result, queues, context, root, directions, limits, templates);
  const visited = new Map();

  while (queues.size > 0) {
    const state = queues.pop();
    const visitKey = `${state.occurrenceKey}|${state.net}|${state.direction}`;
    const previousDepth = visited.get(visitKey);
    if (previousDepth !== undefined && previousDepth <= state.depth) {
      connectContinuation(result, state, result.nodeById.get(nodeKeyFromState(state)));
      continue;
    }
    visited.set(visitKey, state.depth);
    if (state.depth > state.depthLimit) {
      addBoundary(result, state, "depth-limit");
      continue;
    }
    visitNet(result, queues, state, templates, limits);
  }

  return finalizeResult(result);
}

/** Analyze multiple occurrence-aware roots as one bounded hierarchical cone. */
export function analyzeHierarchicalCones(design, roots, options = {}) {
  const normalizedRoots = (Array.isArray(roots) ? roots : [roots]).filter(Boolean);
  if (normalizedRoots.length <= 1) return analyzeHierarchicalCone(design, normalizedRoots[0] || null, options);
  const maximumVisibleNodes = normalizeLimit(
    options.maximumVisibleNodes ?? options.maxNodes,
    DEFAULT_HIERARCHY_CONE_LIMITS.maximumVisibleNodes,
    1
  );
  const templates = options.templates || buildModuleConnectivityTemplates(design, options);
  const results = normalizedRoots.map((root) => analyzeHierarchicalCone(design, root, {
    ...options,
    templates,
    maximumVisibleNodes
  }));
  return finalizeMergedResult(results, normalizedRoots, maximumVisibleNodes);
}

/** Project a bounded hierarchical query while retaining occurrence identity. */
export function projectHierarchicalCone(result, options = {}) {
  const documentId = options.documentId || "hierarchy:projection";
  const nodes = (result?.nodes || []).map((node) => ({
    id: node.id,
    kind: node.kind,
    label: node.label || node.localId,
    moduleName: node.moduleName,
    localId: node.localId,
    direction: node.direction || null,
    type: node.type || null,
    semantics: node.semantics || null,
    occurrencePath: [...(node.occurrencePath || [])],
    ref: {
      documentId,
      unitId: node.moduleName,
      kind: node.kind === "cell" ? "cell" : node.kind,
      localId: node.localId,
      ...(node.occurrencePath?.length ? { occurrencePath: [...node.occurrencePath] } : {})
    }
  }));
  const nodeIds = new Set(nodes.map((node) => node.id));
  const edges = (result?.links || []).filter((link) => nodeIds.has(link.source) && nodeIds.has(link.target)).map((link) => ({
    id: JSON.stringify([link.source, link.target, link.relation]),
    source: link.source,
    target: link.target,
    relation: link.relation,
    depth: link.depth
  }));
  return {
    view: { mode: "hierarchical-cone", root: result?.root || null },
    nodes,
    edges,
    diagnostics: [...(result?.diagnostics || [])],
    truncated: Boolean(result?.truncated),
    hiddenNodeCount: Number(result?.hiddenNodeCount) || 0
  };
}

/**
 * Adapt a hierarchical projection to the renderer-neutral graph contract used
 * by the regular measure/layout/Scene pipeline. Net nodes become explicit hubs;
 * this keeps occurrence identity visible without flattening the source design.
 */
export function projectHierarchicalRenderGraph(result, options = {}) {
  const projection = projectHierarchicalCone(result, options);
  const renderId = (node) => {
    const path = (node.occurrencePath || []).map(encodeURIComponent);
    const id = [...path, encodeURIComponent(node.localId)].join("/");
    return (node.kind === "net" ? "hub" : node.kind) + ":" + id;
  };
  const idMap = new Map(projection.nodes.map((node) => [node.id, renderId(node)]));
  const nodes = projection.nodes.map((node) => {
    const id = idMap.get(node.id);
    if (node.kind === "net") {
      return {
        ...node,
        id,
        kind: "hub",
        label: node.label,
        title: "NET",
        subtitle: node.moduleName,
        ref: { ...node.ref, kind: "net" }
      };
    }
    if (node.kind === "port") {
      const kind = node.direction === "output" ? "output" : "input";
      return { ...node, id, kind, title: kind.toUpperCase(), ref: { ...node.ref, kind } };
    }
    if (node.kind === "cell") {
      const inferred = node.semantics || inferCellKind(node.type || node.label);
      return {
        ...node,
        id,
        gateKind: inferred.kind,
        inferenceSource: inferred.source,
        ...(inferred.naming ? { namingInference: inferred.naming } : {}),
        title: inferred.title || inferred.kind.toUpperCase(),
        subtitle: node.type || node.moduleName,
        pinDirections: { IN: { direction: "input", role: "data" }, OUT: { direction: "output", role: "data" } },
        portDescriptors: [
          { pin: "IN", rawPin: "IN", direction: "input", role: "data", side: "left" },
          { pin: "OUT", rawPin: "OUT", direction: "output", role: "data", side: "right" }
        ]
      };
    }
    return { ...node, id };
  });
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const edges = projection.edges.map((edge) => {
    const source = nodeById.get(idMap.get(edge.source));
    const target = nodeById.get(idMap.get(edge.target));
    const net = source?.kind === "hub" ? source.label : target.label;
    return {
      id: edge.id,
      source: idMap.get(edge.source),
      target: idMap.get(edge.target),
      net,
      sourcePin: "OUT",
      targetPin: "IN",
      sourceRole: "source",
      targetRole: "target",
      relation: edge.relation,
      depth: edge.depth
    };
  });
  return {
    ...projection,
    nodes,
    edges,
    stats: {
      ports: nodes.filter((node) => node.kind === "input" || node.kind === "output").length,
      nets: nodes.filter((node) => node.kind === "hub").length,
      cells: nodes.filter((node) => node.kind === "cell").length,
      assigns: nodes.filter((node) => node.kind === "assign").length
    }
  };
}

function seedRoot(result, queues, context, root, directions, limits, templates) {
  const template = context.template;
  const rootKind = root?.kind || "net";
  const rootId = root?.localId || root?.name;
  if (rootKind === "cell") {
    const cell = template.cellByInstance.get(rootId);
    if (!cell) {
      result.diagnostics.push(diagnostic("missing-root", `Cell ${rootId || "-"} is not present`));
      return;
    }
    addNode(result, context, "cell", cell.instance, null, { label: cell.displayName, type: cell.type });
    for (const direction of directions) {
      const wanted = direction === "fanin" ? ["input", "inout"] : ["output", "inout"];
      for (const pin of cell.pins.filter((item) => wanted.includes(item.direction))) {
        enqueue(queues, result, context, pin.net, direction, 0, direction === "fanin" ? limits.faninDepth : limits.fanoutDepth, {
          from: nodeKey(context, "cell", cell.instance),
          relation: direction,
          terminalId: pin.slot || pin.name
        });
      }
    }
    // A hierarchical instance is also a boundary seed: follow an input port
    // inward for fanout and an output port inward for fanin so the local cone
    // can include real logic inside the child definition.
    if (cell.childModuleName) {
      const childTemplate = templates.get(cell.childModuleName);
      const childContext = resolveOccurrenceContext(templates, result.rootModuleName, [
        ...context.occurrencePath,
        cell.instance
      ]);
      if (childTemplate && childContext) {
        for (const pin of cell.pins) {
          const childPort = childTemplate.portByName.get(pin.childPortName || pin.name);
          if (!childPort) continue;
          const inwardDirection = childPort.direction === "input"
            ? "fanout"
            : childPort.direction === "output" ? "fanin" : null;
          if (!inwardDirection || !directions.includes(inwardDirection)) continue;
          if (!pin.childNet) {
            addBoundary(result, { ...context, net: pin.net, direction: inwardDirection, depth: 0 }, "unresolved-child-port", `${cell.instance}.${pin.childPortName}`);
            continue;
          }
          enqueue(queues, result, childContext, pin.childNet || childPort.name, inwardDirection, 0,
            inwardDirection === "fanin" ? limits.faninDepth : limits.fanoutDepth, {
              from: nodeKey(context, "cell", cell.instance),
              relation: "module-boundary",
              moduleAncestry: [...context.moduleAncestry, cell.childModuleName]
            });
        }
      }
    }
    return;
  }

  const netName = rootKind === "port"
    ? template.portByName.get(rootId)?.name || rootId
    : rootId;
  const rootNets = template.connections.has(netName) ? [netName]
    : template.portNetNames?.get(netName) || [...(template.signalNetNames?.get(netName) || [])];
  if (!netName || !rootNets.length) {
    result.diagnostics.push(diagnostic("missing-root", `Net ${netName || "-"} is not present`));
    return;
  }
  addNode(result, context, rootKind === "port" ? "port" : "net", netName, rootKind === "port" ? netName : null);
  for (const direction of directions) {
    for (const net of rootNets) enqueue(queues, result, context, net, direction, 0, direction === "fanin" ? limits.faninDepth : limits.fanoutDepth);
  }
}

function visitNet(result, queues, state, templates, limits) {
  const context = resolveOccurrenceContext(templates, state.rootModuleName, state.occurrencePath);
  if (!context) {
    addBoundary(result, state, "missing-occurrence");
    return;
  }
  const connection = context.template.connections.get(state.net);
  const netNode = addNode(result, context, "net", state.net, null);
  connectContinuation(result, state, netNode);
  if (!connection) {
    addBoundary(result, state, "missing-net");
    return;
  }
  const boundaryPorts = (context.template.portEndpoints || context.template.ports)
    .filter((port) => port.name === state.net)
    .filter((port) => state.direction === "fanin"
      ? ["output", "inout"].includes(port.direction)
      : ["input", "inout"].includes(port.direction))
    .map((port) => ({
      kind: "port",
      localId: port.name,
      terminalId: port.name,
      direction: port.direction
    }));
  const localEndpoints = state.direction === "fanin" ? connection.drivers : connection.loads;
  const endpoints = uniqueEndpoints([...localEndpoints, ...boundaryPorts]);
  for (const endpoint of endpoints) {
    const endpointNode = addNode(result, context, endpoint.kind, endpoint.localId, endpoint.terminalId, endpoint);
    if (!endpointNode) continue;
    addLink(result, state, endpointNode, state.direction === "fanin" ? "driver" : "load");
    if (endpoint.kind === "cell") {
      followCellEndpoint(result, queues, state, context, endpoint, templates, limits);
    } else if (endpoint.kind === "assign") {
      enqueue(queues, result, context, endpoint.aliasNet, state.direction, state.depth, state.depthLimit, {
        from: endpointNode.id,
        relation: "alias"
      });
    } else if (endpoint.kind === "port") {
      followPortEndpoint(result, queues, state, context, endpoint, templates, limits);
    }
  }
}

/**
 * Preserve the edge that caused a net frontier to be visited. A cell-rooted
 * query used to add the root cell and the next net as disconnected nodes,
 * which made projected cross-occurrence cones lose their entry wire. The
 * traversal direction determines the orientation of this continuation edge;
 * no layout or parser state is involved.
 */
function connectContinuation(result, state, netNode) {
  if (!netNode || !state.from || !result.nodeById.has(state.from)) return;
  const from = result.nodeById.get(state.from);
  const link = state.direction === "fanin"
    ? { source: netNode.id, target: from.id }
    : { source: from.id, target: netNode.id };
  const relation = state.relation || "continuation";
  const key = `${link.source}|${link.target}|${relation}`;
  if (result.linkKeys.has(key)) return;
  result.linkKeys.add(key);
  result.links.push(Object.freeze({ ...link, relation, depth: state.depth }));
}

function followCellEndpoint(result, queues, state, context, endpoint, templates, limits) {
  const cell = context.template.cellByInstance.get(endpoint.localId);
  if (!cell) return;
  if (cell.childModuleName) {
    const childTemplate = templates.get(cell.childModuleName);
    const childPortName = endpoint.childPortName || endpoint.terminalId;
    const childPort = childTemplate?.portByName.get(childPortName);
    if (!childTemplate || !childPort) {
      addBoundary(result, state, "missing-child-port", `${cell.instance}.${childPortName}`);
      return;
    }
    const expectedDirection = state.direction === "fanin" ? ["output", "inout"] : ["input", "inout"];
    if (!expectedDirection.includes(childPort.direction)) {
      if (childPort.direction === "unknown") addBoundary(result, state, "unknown-boundary-direction", `${cell.instance}.${childPortName}`);
      return;
    }
    const nextPath = [...state.occurrencePath, cell.instance];
    if (nextPath.length > limits.maximumDepth || state.moduleAncestry.includes(cell.childModuleName)) {
      addBoundary(result, state, "recursive-cycle", cell.childModuleName);
      return;
    }
    const childContext = resolveOccurrenceContext(templates, state.rootModuleName, nextPath);
    if (!childContext) {
      addBoundary(result, state, "missing-occurrence", nextPath.join("/"));
      return;
    }
    if (Object.hasOwn(endpoint, "childNet") && !endpoint.childNet) {
      addBoundary(result, state, "unresolved-child-port", `${cell.instance}.${childPortName}`);
      return;
    }
    enqueue(queues, result, childContext, endpoint.childNet || childPort.name, state.direction, state.depth, state.depthLimit, {
      from: nodeKey(context, endpoint.kind, endpoint.localId, endpoint.terminalId),
      relation: "module-boundary",
      moduleAncestry: [...state.moduleAncestry, cell.childModuleName]
    });
    return;
  }

  if (cell.type && !templates.has(cell.type)) {
    addBoundary(result, state, "blackbox", cell.type);
  }
  const childDirection = state.direction === "fanin" ? ["input", "inout"] : ["output", "inout"];
  for (const pin of cell.pins.filter((item) => childDirection.includes(item.direction))) {
    enqueue(queues, result, context, pin.net, state.direction, state.depth + 1, state.depthLimit, {
      from: nodeKey(context, endpoint.kind, endpoint.localId, endpoint.terminalId),
      relation: "logic-cell",
      terminalId: pin.slot || pin.name
    });
  }
}

function followPortEndpoint(result, queues, state, context, endpoint, templates, limits) {
  if (context.occurrencePath.length === 0) {
    addBoundary(result, state, "root-port", endpoint.localId);
    return;
  }
  const parentPath = context.occurrencePath.slice(0, -1);
  const parentContext = resolveOccurrenceContext(templates, state.rootModuleName, parentPath);
  const parentInstance = parentContext?.template.cellByInstance.get(context.occurrencePath.at(-1));
  const pins = parentInstance?.pins.filter((item) => (item.childNet || item.childPortName || item.rawName || item.name) === endpoint.localId && item.net);
  if (!pins?.length) {
    addBoundary(result, state, "missing-parent-port", endpoint.localId);
    return;
  }
  const expectedDirection = state.direction === "fanin" ? ["input", "inout"] : ["output", "inout"];
  if (!expectedDirection.includes(endpoint.direction)) {
    if (endpoint.direction === "unknown") addBoundary(result, state, "unknown-boundary-direction", endpoint.localId);
    return;
  }
  for (const pin of pins) {
    const parentEndpoint = {
      kind: "cell",
      localId: parentInstance.instance,
      terminalId: pin.slot || pin.name,
      pin: pin.name,
      slot: pin.slot || pin.name,
      direction: pin.direction,
      childModuleName: parentInstance.childModuleName,
      childPortName: pin.childPortName,
      childNet: pin.childNet
    };
    addNode(result, parentContext, "cell", parentEndpoint.localId, parentEndpoint.terminalId, parentEndpoint);
    enqueue(queues, result, parentContext, pin.net, state.direction, state.depth, state.depthLimit, {
      from: nodeKey(context, endpoint.kind, endpoint.localId, endpoint.terminalId),
      relation: "module-boundary",
      moduleAncestry: state.moduleAncestry.slice(0, -1)
    });
  }
}

function enqueue(queues, result, context, net, direction, depth, depthLimit, link = {}) {
  if (!net) return;
  if (queues.size >= result.limits.maximumFrontier) {
    result.truncated = true;
    result.hiddenNodeCount += 1;
    if (!result.boundaryKeys.has("frontier-limit")) result.diagnostics.push(diagnostic("frontier-limit", `Frontier limit reached at ${net}`));
    result.boundaryKeys.add("frontier-limit");
    return;
  }
  queues.push({
    rootModuleName: result.rootModuleName,
    occurrencePath: [...context.occurrencePath],
    occurrenceKey: context.occurrenceKey,
    moduleName: context.moduleName,
    moduleAncestry: context.moduleAncestry,
    net,
    direction,
    depth,
    depthLimit,
    ...link
  });
}

function addNode(result, context, kind, localId, terminalId = null, extra = {}) {
  const id = nodeKey(context, kind, localId, terminalId);
  if (result.nodeById.has(id)) return result.nodeById.get(id);
  if (result.nodes.length >= result.limits.maximumVisibleNodes) {
    result.truncated = true;
    result.hiddenNodeCount += 1;
    if (!result.boundaryKeys.has("node-limit")) {
      result.boundaryKeys.add("node-limit");
      result.diagnostics.push(diagnostic("node-limit", "Visible node limit reached in " + context.moduleName));
    }
    return null;
  }
  const node = Object.freeze({
    id,
    kind,
    moduleName: context.moduleName,
    occurrencePath: Object.freeze([...context.occurrencePath]),
    localId,
    ...(kind === "cell" ? { semantics: context.template.cellByInstance.get(localId)?.semantics } : {}),
    ...(terminalId && kind !== "cell" ? { terminalId } : {}),
    ...(extra.direction ? { direction: extra.direction } : {}),
    ...(extra.pin ? { pin: extra.pin } : {}),
    ...("label" in extra ? { label: extra.label } : {}),
    ...(extra.type ? { type: extra.type } : {})
  });
  result.nodeById.set(id, node);
  result.nodes.push(node);
  return node;
}

function addLink(result, state, endpointNode, relation) {
  const netId = nodeKeyFromState(state);
  const link = relation === "driver"
    ? { source: endpointNode.id, target: netId, relation, depth: state.depth }
    : { source: netId, target: endpointNode.id, relation, depth: state.depth };
  const key = `${link.source}|${link.target}|${relation}`;
  if (result.linkKeys.has(key)) return;
  result.linkKeys.add(key);
  result.links.push(Object.freeze(link));
}

function addBoundary(result, state, reason, detail = null) {
  const key = `${state.occurrenceKey}|${state.net}|${state.direction}|${reason}|${detail || ""}`;
  if (result.boundaryKeys.has(key)) return;
  result.boundaryKeys.add(key);
  result.diagnostics.push(diagnostic(reason, detail || `${state.moduleName}.${state.net}`));
}

function resolveOccurrenceContext(templates, rootModuleName, occurrencePath) {
  const rootTemplate = templates.get(rootModuleName);
  if (!rootTemplate) return null;
  let template = rootTemplate;
  const moduleAncestry = [rootModuleName];
  for (const segment of occurrencePath) {
    const cell = template.cellByInstance.get(segment);
    if (!cell?.childModuleName) return null;
    template = templates.get(cell.childModuleName);
    if (!template) return null;
    moduleAncestry.push(template.moduleName);
  }
  return {
    template,
    moduleName: template.moduleName,
    occurrencePath: [...occurrencePath],
    occurrenceKey: JSON.stringify([rootModuleName, ...occurrencePath]),
    moduleAncestry
  };
}

function createResult(root, rootModuleName, rootPath, limits) {
  return {
    root: root ? { ...root, occurrencePath: [...rootPath] } : null,
    rootModuleName,
    rootOccurrencePath: [...rootPath],
    limits,
    nodes: [],
    nodeById: new Map(),
    links: [],
    linkKeys: new Set(),
    diagnostics: [],
    boundaryKeys: new Set(),
    hiddenNodeCount: 0,
    truncated: false
  };
}

function finalizeResult(result) {
  return Object.freeze({
    root: result.root ? Object.freeze(result.root) : null,
    rootModuleName: result.rootModuleName,
    rootOccurrencePath: Object.freeze([...result.rootOccurrencePath]),
    nodes: Object.freeze(result.nodes.toSorted(compareNode)),
    links: Object.freeze(result.links.toSorted(compareLink)),
    diagnostics: Object.freeze(result.diagnostics.toSorted(compareDiagnostic)),
    hiddenNodeCount: result.hiddenNodeCount,
    truncated: result.truncated
  });
}

function finalizeMergedResult(results, roots, maximumVisibleNodes) {
  const nodes = [];
  const nodeById = new Map();
  let hiddenNodeCount = 0;
  let truncated = false;
  const links = new Map();
  const diagnostics = new Map();
  for (const result of results) {
    hiddenNodeCount += result.hiddenNodeCount || 0;
    truncated ||= result.truncated;
    for (const node of result.nodes || []) {
      if (nodeById.has(node.id)) continue;
      if (nodes.length >= maximumVisibleNodes) {
        hiddenNodeCount += 1;
        truncated = true;
        continue;
      }
      nodeById.set(node.id, node);
      nodes.push(node);
    }
    for (const link of result.links || []) {
      const key = `${link.source}|${link.target}|${link.relation || ""}`;
      if (!links.has(key) && nodeById.has(link.source) && nodeById.has(link.target)) links.set(key, link);
    }
    for (const item of result.diagnostics || []) {
      const key = `${item.code || ""}|${item.message || ""}`;
      diagnostics.set(key, item);
    }
  }
  const first = results[0] || null;
  return Object.freeze({
    root: roots.length === 1 ? first?.root || null : Object.freeze({ roots: roots.map((root) => ({ ...root })) }),
    rootModuleName: first?.rootModuleName || null,
    rootOccurrencePath: Object.freeze([...(first?.rootOccurrencePath || [])]),
    nodes: Object.freeze(nodes.toSorted(compareNode)),
    links: Object.freeze([...links.values()].toSorted(compareLink)),
    diagnostics: Object.freeze([...diagnostics.values()].toSorted(compareDiagnostic)),
    hiddenNodeCount,
    truncated
  });
}

function normalizeLimits(options) {
  return {
    faninDepth: normalizeLimit(options.faninDepth, DEFAULT_HIERARCHY_CONE_LIMITS.faninDepth, 0),
    fanoutDepth: normalizeLimit(options.fanoutDepth, DEFAULT_HIERARCHY_CONE_LIMITS.fanoutDepth, 0),
    maximumVisibleNodes: normalizeLimit(options.maximumVisibleNodes ?? options.maxNodes, DEFAULT_HIERARCHY_CONE_LIMITS.maximumVisibleNodes, 1),
    maximumFrontier: normalizeLimit(options.maximumFrontier, DEFAULT_HIERARCHY_CONE_LIMITS.maximumFrontier, 1),
    maximumDepth: normalizeLimit(options.maximumDepth, 64, 0)
  };
}

function normalizeDirections(value) {
  if (value === "fanin" || value === "fanout") return [value];
  return ["fanin", "fanout"];
}

function normalizeOccurrencePath(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return [];
  return value.filter((segment) => typeof segment === "string" && segment.length > 0);
}

function normalizeDirection(value) {
  return value === "input" || value === "output" || value === "inout" ? value : "unknown";
}

function nodeKey(context, kind, localId, terminalId = null) {
  return [context.occurrenceKey, kind, localId, kind === "cell" ? "" : terminalId || ""].join("|");
}

function nodeKeyFromState(state) {
  return [state.occurrenceKey, "net", state.net, ""].join("|");
}

function uniqueEndpoints(endpoints) {
  const seen = new Set();
  return endpoints.filter((endpoint) => {
    const key = `${endpoint.kind}|${endpoint.localId}|${endpoint.terminalId || ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).toSorted(compareEndpoint).map((endpoint) => Object.freeze({ ...endpoint }));
}

function compareNamed(left, right) {
  return compareValues(left?.name || left?.instance, right?.name || right?.instance);
}

function compareEndpoint(left, right) {
  return compareValues(`${left.kind}:${left.localId}:${left.terminalId || ""}`, `${right.kind}:${right.localId}:${right.terminalId || ""}`);
}

function compareNode(left, right) {
  return compareValues(left.id, right.id);
}

function compareLink(left, right) {
  return compareValues(`${left.source}|${left.target}|${left.relation}`, `${right.source}|${right.target}|${right.relation}`);
}

function compareDiagnostic(left, right) {
  return compareValues(`${left.code}:${left.message}`, `${right.code}:${right.message}`);
}

function compareStates(left, right) {
  return left.depth - right.depth || compareValues(left.occurrenceKey, right.occurrenceKey)
    || compareValues(left.net, right.net) || compareValues(left.direction, right.direction)
    || compareValues(left.from || "", right.from || "") || compareValues(left.relation || "", right.relation || "");
}

function compareValues(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeLimit(value, fallback, minimum) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(minimum, Math.floor(number)) : fallback;
}

function diagnostic(code, message) {
  return Object.freeze({ code, severity: "warning", message });
}
