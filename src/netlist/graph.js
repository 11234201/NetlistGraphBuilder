import { LIBERTY_LIMITS } from "../contracts/liberty.js";
import { inferPinDirection } from "../infer/defaultCellRules.js";
import { resolveCellSemantics } from "../infer/cell_semantics.js";
import { builtinCellTitle } from "../infer/builtin_cells.js";
import { getNetDisplayName, getPortDisplayName, getPinNetReferences, isExpandableRange, vectorRangeDiagnostic } from "./model.js";
import { isInvertingOutputGate } from "../infer/defaultCellRules.js";
import { getPinConnectionEndpoints } from "./pin_connections.js";

export function buildSchematicGraph(module, options = {}) {
  const overrides = normalizeGraphOverrides(options.overrides);
  const moduleList = Array.isArray(options.moduleLibrary)
    ? options.moduleLibrary
    : Array.isArray(options.design?.modules)
      ? options.design.modules
      : options.moduleLibrary instanceof Map
        ? [...options.moduleLibrary.values()]
        : [];
  const moduleByName = normalizeModuleLibrary(options.moduleLibrary || options.design?.modules);
  const sameFileModules = new Map();
  if (module.sourceFile) {
    for (const item of moduleList) {
      if (item.sourceFile !== module.sourceFile) continue;
      for (const key of [item.name, item.originalName]) {
        if (key && !sameFileModules.has(key)) sameFileModules.set(key, item);
      }
    }
  }
  const cellConfig = options.cellConfig || null;
  const graph = {
    moduleName: module.name,
    moduleDisplayName: module.displayName,
    ...(module.originalName ? { timingModuleName: module.originalName } : {}),
    ...(module.attributes?.length ? { moduleAttributes: module.attributes } : {}),
    nodes: [],
    edges: [],
    diagnostics: [...module.diagnostics],
    stats: {
      ports: module.ports.length,
      nets: module.nets.length,
      cells: module.cells.length,
      assigns: module.assigns.length
    }
  };

  const nodeById = new Map();
  const drivers = new Map();
  const loads = new Map();
  const netKindByName = new Map(module.nets.map((net) => [net.name, net.declaredKind]));
  const netRanges = new Map(module.nets.filter((net) => net.range).map((net) => [net.name, net.range]));
  const referencedNets = collectReferencedNets(module);
  const knownLimitNets = new Set(graph.diagnostics.filter((d) => d.code === "vector-width-limit").map((d) => d.net));
  const expandedPortsByName = new Map(module.ports.map((port) => [
    port.name,
    expandPortEndpoints(port, referencedNets, graph, knownLimitNets)
  ]));
  const nodeIdentityGroups = buildNodeIdentityGroups(module, expandedPortsByName, referencedNets);
  const makeNodeId = (prefix, value) => makeCollisionAwareId(prefix, value, nodeIdentityGroups);

  const addNode = (node) => {
    if (!nodeById.has(node.id)) {
      nodeById.set(node.id, node);
      graph.nodes.push(node);
    }
    return nodeById.get(node.id);
  };

  const addLoad = (net, load) => {
    if (!loads.has(net)) {
      loads.set(net, []);
    }
    loads.get(net).push(load);
  };
  const addDriver = (net, driver) => {
    if (!drivers.has(net)) drivers.set(net, []);
    drivers.get(net).push(driver);
  };

  for (const [order, declaredPort] of module.ports.entries()) {
    for (const port of expandedPortsByName.get(declaredPort.name) || []) {
      if (port.direction === "input" || port.direction === "inout") {
        const node = addNode({
          id: makeNodeId("input", port.name),
          kind: "input",
          label: port.displayName,
          title: "INPUT",
          order,
          ref: port
        });
        applyNodePropertyOverrides(node, overrides);
        addDriver(port.name, {
          nodeId: node.id,
          pin: port.displayName,
          source: "port"
        });
      }

      if (port.direction === "output" || port.direction === "inout") {
        const node = addNode({
          id: makeNodeId("output", port.name),
          kind: "output",
          label: port.displayName,
          title: "OUTPUT",
          order,
          ref: port
        });
        applyNodePropertyOverrides(node, overrides);
        addLoad(port.name, {
          nodeId: node.id,
          pin: port.displayName,
          source: "port"
        });
      }
    }
  }

  for (const cell of module.cells) {
    const referencedModule = sameFileModules.get(cell.type) || moduleByName.get(cell.type);
    const { kind: cellKind, pinDirections, libraryCell, builtinCell, builtinRejection, diagnostics } = resolveCellSemantics(cell, {
      moduleDefinition: referencedModule, cellConfig, cellLibrary: options.cellLibrary,
      builtinCellRecognition: options.builtinCellRecognition !== false,
      netRanges,
      overrides: overrides.cellPinDirections[cell.instance] || {}
    });
    graph.diagnostics.push(...diagnostics.slice(0, Math.max(0, LIBERTY_LIMITS.maxDiagnostics - graph.diagnostics.length)));
    const node = addNode({
      id: makeNodeId("cell", cell.instance),
      kind: "cell",
      gateKind: cellKind.kind,
      inferenceSource: cellKind.source,
      ...(cellKind.naming ? { namingInference: cellKind.naming } : {}),
      ...(builtinCell && cellKind.source === "builtin" ? { builtinInfo: { name: cell.type, ...builtinCell } } : {}),
      ...(builtinRejection ? { builtinRejection } : {}),
      ...(libraryCell ? { libraryInfo: { name: libraryCell.libraryName, sourceName: libraryCell.sourceName,
        logicStatus: options.builtinCellRecognition === false && libraryCell.logic.legacyStatus || libraryCell.logic.status,
        functions: Object.fromEntries(Object.values(libraryCell.pins)
          .filter((pin) => pin.function !== null).map((pin) => [pin.name, pin.function])) } } : {}),
      label: cell.instanceDisplayName || cell.instance,
      title: (builtinCell && cellKind.source === "builtin" && builtinCellTitle(builtinCell)) || getCellTitle(cell, cellKind),
      subtitle: cell.typeDisplayName || cell.type,
      pinDirections,
      portDescriptors: cell.pins.flatMap((pin) => {
        const pinName = pin.pinDisplayName || pin.pin;
        const rule = pinDirections[pinName] || pinDirections[pin.pin] || inferPinDirection(pin.pin, cell.type);
        const endpoints = getPinConnectionEndpoints(pin);
        return (endpoints.length ? endpoints : [{ pin: pinName }]).map((endpoint) => ({
          pin: endpoint.pin,
          rawPin: pin.pin,
          ...(options.builtinCellRecognition !== false && !endpoints.length ? {
            connectionIssue: pin.connection?.kind === "unsupported" ? "unsupported-pin-expression" : "unconnected-pin"
          } : {}),
          direction: rule.direction,
          role: rule.role,
          side: rule.side || (rule.direction === "output" ? "right" : "left")
        }));
      }),
      outputBubble: isInvertingOutputGate(cellKind.kind),
      referencedModuleName: referencedModule?.name || null,
      referencedModuleDisplayName: referencedModule?.displayName || referencedModule?.name || null,
      ...(referencedModule?.attributes?.length ? { referencedModuleAttributes: referencedModule.attributes } : {}),
      navigationTarget: referencedModule ? { kind: "unit", id: referencedModule.name } : null,
      ref: cell
    });
    applyNodePropertyOverrides(node, overrides);

    for (const pin of cell.pins) {
      for (const reference of getPinConnectionEndpoints(pin)) {
        const net = reference.name;
        const pinDirection = pinDirections[pin.pinDisplayName || pin.pin] ||
          inferPinDirection(pin.pin, cell.type);
        if (["power", "internal"].includes(pinDirection.role)) continue;
        if (pinDirection.direction === "output" || pinDirection.direction === "inout") {
          addDriver(net, {
            nodeId: node.id,
            pin: reference.pin,
            source: "cell"
          });
        }
        if (pinDirection.direction !== "output") {
          addLoad(net, {
            nodeId: node.id,
            pin: reference.pin,
            source: "cell"
          });
        }
      }
    }
  }

  for (const assign of module.assigns) {
    const node = addNode({
      id: makeNodeId("assign", `${assign.lhs}:${assign.rhs}`),
      kind: "assign",
      gateKind: "alias",
      inferenceSource: "assign",
      label: assign.lhsDisplayName || assign.lhs,
      title: "ALIAS",
      subtitle: "assign alias",
      ref: assign
    });
    applyNodePropertyOverrides(node, overrides);

    addLoad(assign.rhs, {
      nodeId: node.id,
      pin: "I",
      source: "assign"
    });
    addDriver(assign.lhs, {
      nodeId: node.id,
      pin: "Z",
      source: "assign"
    });
  }

  for (const [net, netLoads] of loads.entries()) {
    const netDrivers = drivers.get(net) || [createImplicitDriver(
      module, graph, addNode, net, overrides, makeNodeId, netKindByName
    )];
    if (netDrivers.length > 1) {
      graph.diagnostics.push({
        severity: "warning",
        message: `Net ${getNetDisplayName(module, net)} has multiple drivers`,
        driverCount: netDrivers.length
      });
    }
    for (const driver of netDrivers) {
      for (const load of netLoads) {
        if (driver.nodeId === load.nodeId && driver.pin === load.pin) continue;
        graph.edges.push({
          id: makeId("edge", `${driver.nodeId}:${load.nodeId}:${net}:${graph.edges.length}`),
          source: driver.nodeId,
          target: load.nodeId,
          net,
          label: getNetDisplayName(module, net),
          sourcePin: driver.pin,
          targetPin: load.pin
        });
      }
    }
  }

  annotateGraphMetadata(graph, module);
  const netAttributes = collectNetAttributes(module);
  if (Object.keys(netAttributes).length > 0) {
    graph.netAttributes = netAttributes;
  }

  return graph;
}

function collectReferencedNets(module) {
  return new Set([
    ...module.cells.flatMap((cell) => cell.pins.flatMap((pin) => getPinNetReferences(pin).map((ref) => ref.name))),
    ...module.assigns.flatMap((assign) => [assign.lhs, assign.rhs])
  ].filter(Boolean));
}

function expandPortEndpoints(port, referencedNets, graph, knownLimitNets) {
  const range = port.range;
  if (!range) return [port];
  if (!isExpandableRange(range.msb, range.lsb)) {
    if (!knownLimitNets.has(port.name)) {
      graph.diagnostics.push(vectorRangeDiagnostic(graph.moduleName, port.name, range.msb, range.lsb, port.span));
    }
    return [port];
  }

  const step = range.msb <= range.lsb ? 1 : -1;
  const bits = [];
  for (let index = range.msb; ; index += step) {
    const bitName = `${port.name}[${index}]`;
    const bitAttributes = Array.isArray(port.attributes) && port.attributes.length
      ? port.attributes.filter((attr) => !attr.bitTarget || attr.bitTarget === bitName)
      : null;
    bits.push({
      ...port,
      ...(bitAttributes ? { attributes: bitAttributes } : {}),
      name: bitName,
      displayName: `${port.displayName}[${index}]`,
      parentName: port.name,
      bitIndex: index
    });
    if (index === range.lsb) break;
  }

  const referencedBits = bits.filter((bit) => referencedNets.has(bit.name));
  if (referencedNets.has(port.name) && referencedBits.length === 0) {
    return [port];
  }
  if (referencedNets.has(port.name)) {
    bits.push(port);
  }
  return bits;
}

function annotateGraphMetadata(graph, module) {
  const fanoutByNodeId = new Map();
  for (const edge of graph.edges) {
    fanoutByNodeId.set(edge.source, (fanoutByNodeId.get(edge.source) || 0) + 1);
  }
  for (const node of graph.nodes) {
    if (node.kind !== "cell") {
      continue;
    }
    const outputNets = uniqueValues((node.ref?.pins || [])
      .filter((pin) => {
        const pinName = pin.pinDisplayName || pin.pin;
        const direction = node.pinDirections?.[pinName]?.direction;
        return direction === "output" || direction === "inout";
      })
      .flatMap((pin) => getPinNetReferences(pin).map((ref) => ref.displayName || getNetDisplayName(module, ref.name))));
    const fanout = fanoutByNodeId.get(node.id) || 0;
    node.metadata = {
      cellType: node.subtitle || "-",
      instance: node.label,
      outputNets,
      fanout
    };
    node.metadataText = `${node.metadata.cellType} | ${outputNets.join(", ") || "-"} | fo ${fanout}`;
  }
}

function normalizeModuleLibrary(value) {
  if (value instanceof Map) return value;
  const modules = Array.isArray(value) ? value : value?.modules || [];
  return new Map(modules.map((item) => [item.name, item]));
}

function collectNetAttributes(module) {
  const result = {};
  for (const net of module.nets || []) {
    if (Array.isArray(net.attributes) && net.attributes.length > 0) {
      result[net.name] = net.attributes;
    }
  }
  return result;
}

function getCellTitle(cell, cellKind) {
  if (cellKind.kind === "module") {
    return "MODULE";
  }
  if (cellKind.kind !== "blackbox") {
    return cellKind.kind.toUpperCase();
  }
  if (cellKind.naming?.core) return cellKind.naming.core;

  const type = String(cell.typeDisplayName || cell.type || "BLACKBOX").replace(/^\\/, "");
  const driveStrengthIndex = type.search(/X\d/i);
  const functionalPrefix = driveStrengthIndex > 0
    ? type.slice(0, driveStrengthIndex)
    : type.match(/^[A-Za-z]+\d*/)?.[0] || type;
  return functionalPrefix.slice(0, 18).toUpperCase();
}

function applyNodePropertyOverrides(node, overrides) {
  const propertyOverride = overrides.nodeProperties[node.id];
  if (!propertyOverride) {
    return;
  }

  for (const key of ["label", "title", "subtitle", "gateKind", "inferenceSource"]) {
    if (propertyOverride[key] !== undefined && propertyOverride[key] !== "") {
      node[key] = String(propertyOverride[key]);
      if (key === "title") node.hasExplicitTitle = true;
      if (key === "gateKind") node.hasExplicitGateKind = true;
    }
  }
}

function normalizeGraphOverrides(overrides) {
  return {
    nodeProperties: overrides?.nodeProperties || {},
    cellPinDirections: overrides?.cellPinDirections || {}
  };
}

function createImplicitDriver(module, graph, addNode, net, overrides, makeNodeId = makeId, netKindByName = null) {
  const constant = isConstantNet(net, netKindByName);
  const kind = constant ? "constant" : "implicit";
  const node = addNode({
    id: makeNodeId(kind, net),
    kind,
    label: getNetDisplayName(module, net),
    title: constant ? "CONST" : "IMPLICIT",
    order: -1,
    ref: { name: net, displayName: getNetDisplayName(module, net) }
  });
  applyNodePropertyOverrides(node, overrides);

  if (!constant) {
    graph.diagnostics.push({
      severity: "warning",
      message: `Net ${getNetDisplayName(module, net)} has no explicit driver`
    });
  }

  return {
    nodeId: node.id,
    pin: getPortDisplayName(module, net),
    source: kind
  };
}

function isConstantNet(net, netKindByName) {
  if (netKindByName?.has(net)) {
    return netKindByName.get(net) === "literal";
  }
  return /^(?:\d+)?'[sS]?[bBdDhHoO][0-9a-fA-FxXzZ?_]+$/.test(net) ||
    /^'[01xXzZ]$/.test(net) || /^-?\d+$/.test(net);
}

function uniqueValues(values) {
  return [...new Set(values.filter(Boolean))];
}

export function makeId(prefix, value) {
  const safe = String(value).replace(/[^A-Za-z0-9_:.~-]+/g, "_");
  return `${prefix}:${safe}`;
}

function buildNodeIdentityGroups(module, expandedPortsByName, referencedNets) {
  const valuesByPrefix = new Map([
    ["input", module.ports.flatMap((port) => (expandedPortsByName.get(port.name) || [])
      .filter((item) => item.direction === "input" || item.direction === "inout").map((item) => item.name))],
    ["output", module.ports.flatMap((port) => (expandedPortsByName.get(port.name) || [])
      .filter((item) => item.direction === "output" || item.direction === "inout").map((item) => item.name))],
    ["cell", module.cells.map((cell) => cell.instance)],
    ["assign", module.assigns.map((assign) => `${assign.lhs}:${assign.rhs}`)],
    ["implicit", [...module.nets.map((net) => net.name), ...referencedNets]],
    ["constant", [...referencedNets]]
  ]);
  const result = new Map();
  for (const [prefix, values] of valuesByPrefix) {
    const byLegacyId = new Map();
    for (const value of values) {
      const id = makeId(prefix, value);
      if (!byLegacyId.has(id)) byLegacyId.set(id, new Set());
      byLegacyId.get(id).add(String(value));
    }
    result.set(prefix, byLegacyId);
  }
  return result;
}

function makeCollisionAwareId(prefix, value, groups) {
  const legacyId = makeId(prefix, value);
  const identities = groups.get(prefix)?.get(legacyId);
  if (!identities || identities.size < 2) return legacyId;
  const raw = String(value), legacyValue = legacyId.slice(prefix.length + 1);
  return raw === legacyValue ? legacyId : `${legacyId}~${encodeURIComponent(raw)}`;
}
