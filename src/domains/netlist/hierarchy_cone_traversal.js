import { PriorityQueue } from "../../foundation/priority_queue.js";
import { compareValues } from "./hierarchy_detail_plan.js";
import { uniqueEndpoints } from "./hierarchy_template_builder.js";
import { resolveOccurrenceContext } from "./hierarchy_template_registry.js";

export function traverseHierarchyCone(result, templates, root, directions) {
  const { rootModuleName, rootOccurrencePath: rootPath, limits } = result;
  const context = resolveOccurrenceContext(templates, rootModuleName, rootPath);
  if (!context) {
    result.partial = true;
    result.diagnostics.push(diagnostic("missing-occurrence", `Unknown occurrence ${rootModuleName || "-"}`));
    return;
  }
  appendTemplateDiagnostics(result, context);
  if (root?.moduleName && root.moduleName !== context.moduleName) {
    result.partial = true;
    result.diagnostics.push(diagnostic("occurrence-module-mismatch", `${root.moduleName} at ${rootPath.join("/") || "$"}`));
    return;
  }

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
}

function seedRoot(result, queues, context, root, directions, limits, templates) {
  const template = context.template;
  const rootKind = root?.kind || "net";
  const rootId = root?.localId || root?.name;
  if (rootKind === "cell") {
    const cell = template.cellByInstance.get(rootId);
    if (!cell) {
      result.partial = true;
      result.diagnostics.push(diagnostic("missing-root", `Cell ${rootId || "-"} is not present`));
      return;
    }
    appendTemplateDiagnostics(result, context, cell.instance);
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
      const childContext = resolveOccurrenceContext(templates, result.rootModuleName, [
        ...context.occurrencePath,
        cell.instance
      ]);
      const childTemplate = childContext?.template;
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
    result.partial = true;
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
  appendTemplateDiagnostics(result, context);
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
  appendTemplateDiagnostics(result, context, cell.instance);
  if (cell.childModuleName) {
    const childPortName = endpoint.childPortName || endpoint.terminalId;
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
    appendTemplateDiagnostics(result, childContext);
    const childPort = childContext.template.portByName.get(childPortName);
    if (!childPort) { addBoundary(result, state, "missing-child-port", `${cell.instance}.${childPortName}`); return; }
    const expectedDirection = state.direction === "fanin" ? ["output", "inout"] : ["input", "inout"];
    if (!expectedDirection.includes(childPort.direction)) {
      if (childPort.direction === "unknown") addBoundary(result, state, "unknown-boundary-direction", `${cell.instance}.${childPortName}`);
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

  if (cell.type && !templates.has(cell.type) && cell.operatorInfo?.origin !== "expression") {
    if (cell.semantics?.naming?.interface === "incompatible" ||
        cell.operatorInfo?.recognized && cell.operatorInfo.interfaceStatus !== "verified") {
      addBoundary(result, state, "unverified-interface", cell.type);
    } else if (cell.blackbox || cell.semantics?.kind === "blackbox") {
      addBoundary(result, state, "blackbox", cell.type);
    }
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
  if (parentContext) appendTemplateDiagnostics(result, parentContext, parentInstance?.instance);
  const pins = parentInstance?.pins.filter((item) => item.net && (Object.hasOwn(item, "childNet")
    ? item.childNet === endpoint.localId : (item.childPortName || item.rawName || item.name) === endpoint.localId));
  if (!pins?.length) {
    const unverified = parentInstance?.pins.some(item => item.childPortName && !item.childNet);
    if (unverified) result.partial = true;
    addBoundary(result, state, unverified ? "unresolved-child-port" : "missing-parent-port", endpoint.localId);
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
    ...(kind === "cell" && context.template.cellByInstance.get(localId)?.operatorInfo ? {
      operatorInfo: context.template.cellByInstance.get(localId).operatorInfo,
      label: context.template.cellByInstance.get(localId).displayName,
      type: context.template.cellByInstance.get(localId).type
    } : {}),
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
  if (/^(?:missing|unknown|unresolved)-/.test(reason) || reason === "recursive-cycle") result.partial = true;
  result.diagnostics.push(diagnostic(reason, detail || `${state.moduleName}.${state.net}`));
}

function appendTemplateDiagnostics(result, context, activeInstance = null) {
  for (const item of context.template.diagnostics || []) {
    if (item.instance && item.instance !== activeInstance) continue;
    const key = JSON.stringify([context.occurrenceKey, item.code, item.parameter, item.net, item.reason, item.instance, item.pin]);
    if (result.templateDiagnosticKeys.has(key) || result.templateDiagnosticKeys.size >= 200) continue;
    result.templateDiagnosticKeys.add(key);
    result.partial ||= item.partial === true;
    result.diagnostics.push({ ...item, moduleName: context.moduleName, occurrencePath: [...context.occurrencePath] });
  }
}

function nodeKey(context, kind, localId, terminalId = null) {
  return [context.occurrenceKey, kind, localId, kind === "cell" ? "" : terminalId || ""].join("|");
}

function nodeKeyFromState(state) {
  return [state.occurrenceKey, "net", state.net, ""].join("|");
}

function compareStates(left, right) {
  return left.depth - right.depth || compareValues(left.occurrenceKey, right.occurrenceKey)
    || compareValues(left.net, right.net) || compareValues(left.direction, right.direction)
    || compareValues(left.from || "", right.from || "") || compareValues(left.relation || "", right.relation || "");
}

function diagnostic(code, message) {
  return Object.freeze({ code, severity: "warning", message });
}
