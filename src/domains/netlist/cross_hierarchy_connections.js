import { parseLibertyFunction } from "../../infer/liberty_function.js";
import { createHierarchyOccurrenceReader, getHierarchyTemplatePathFacts } from "./hierarchy_connectivity.js";

const knownDirection = direction => direction === "input" || direction === "output";
const append = (map, key, value) => {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
};

// Each occurrence has a separate address space. These readers only index
// reached instances and connected terminals, including on the reverse walk.
export function createCrossHierarchyConnections(templates, rootModuleName, budget) {
  const resolveOccurrence = createHierarchyOccurrenceReader(templates, rootModuleName);
  const contexts = new Map(), states = new Map();
  function readContext(path) {
    const key = JSON.stringify(path);
    if (!contexts.has(key)) {
      const occurrence = resolveOccurrence(path);
      contexts.set(key, occurrence && {
        ...occurrence, facts: getHierarchyTemplatePathFacts(occurrence.template), cellIndexes: new Map()
      });
      if (occurrence) budget.work.expandedOccurrences++;
    }
    return contexts.get(key);
  }

  function intern(context, kind, localId, terminal, properties) {
    const id = JSON.stringify([context.occurrenceKey, kind, localId, terminal]);
    if (!states.has(id)) states.set(id, { id, context, kind, localId, terminal, ...properties });
    return states.get(id);
  }

  function net(context, name) {
    const reference = context.facts?.references.get(name);
    return intern(context, "net", name, null, { name, reference });
  }

  function port(context, endpoint) {
    return intern(context, "port", endpoint.name, null, { name: endpoint.name, reference: endpoint, endpoint });
  }

  function pin(context, cell, descriptor) {
    const reference = context.facts?.references.get(descriptor.net);
    return intern(context, "pin", cell.instance, descriptor.slot, { name: descriptor.net, reference, cell, descriptor });
  }

  function findPort(context, name) {
    return context.facts ? context.facts.portsByNet.get(name) : context.template.portEndpoints?.find(entry =>
      entry.name === name && !entry.unresolved);
  }

  function childNet(context, descriptor) {
    return context.facts ? context.facts.childNets.get(descriptor) : descriptor.childNet;
  }

  function cellIndex(context, cell) {
    if (context.cellIndexes.has(cell.instance)) return context.cellIndexes.get(cell.instance);
    if (!budget.scan(cell.pins.length)) return null;
    const bySlot = new Map(), byRaw = new Map(), byChildNet = new Map(), byDirection = { input: [], output: [] };
    for (const descriptor of cell.pins) {
      bySlot.set(descriptor.slot, bySlot.has(descriptor.slot) ? null : descriptor);
      append(byRaw, descriptor.rawName, descriptor);
      if (descriptor.displayName !== descriptor.rawName) append(byRaw, descriptor.displayName, descriptor);
      const target = childNet(context, descriptor);
      if (target) append(byChildNet, target, descriptor);
      if (!usablePin(context, descriptor)) continue;
      byDirection[descriptor.direction].push(descriptor);
    }
    const index = { bySlot, byRaw, byChildNet, byDirection };
    context.cellIndexes.set(cell.instance, index);
    return index;
  }

  function usablePin(context, descriptor) {
    return descriptor?.directionVerified && knownDirection(descriptor.direction) && !descriptor.unresolved &&
      !context.facts?.invalidOutputs.has(descriptor);
  }

  function* endpointStates(endpoint, side) {
    const { ref, signalSpan } = endpoint;
    const occurrencePath = ref.occurrencePath || [];
    if (!budget.scan(occurrencePath.length)) return;
    const context = readContext(occurrencePath);
    if (!context || context.moduleName !== ref.unitId) {
      yield { issue: "missing-occurrence" };
      return;
    }
    if (new Set(context.moduleAncestry).size !== context.moduleAncestry.length) {
      yield { issue: "recursive-hierarchy" };
      return;
    }
    if (ref.kind === "cell" || ref.kind === "pin" || ref.kind === "expression") {
      const cell = context.template.cellByInstance.get(ref.localId);
      const index = cell && cellIndex(context, cell);
      const terminal = ref.terminalId;
      const exact = terminal && index?.bySlot.get(terminal);
      const pins = terminal ? exact ? [exact] : index?.byRaw.get(terminal) :
        side === "ends" && !index?.byDirection.output.length ? index?.byDirection.input : index?.byDirection.output;
      if (!pins?.length) {
        yield { issue: "missing-terminal" };
        return;
      }
      const coverage = [];
      for (const descriptor of pins) {
        if (!budget.scan(1)) return;
        const state = pin(context, cell, descriptor);
        if (!matchesSpan(signalSpan, context, state.reference)) continue;
        if (usablePin(context, descriptor)) {
          if (signalSpan) coverage.push(rangeOf(state.reference));
          yield { state };
        } else yield { issue: "unverified-terminal", state };
        if (budget.exhausted) return;
      }
      if (signalSpan && !coversSpan(coverage, signalSpan)) yield { issue: "unresolved-signal-range" };
      return;
    }
    const isPort = ["port", "input", "output"].includes(ref.kind);
    const template = context.template;
    const exactPort = isPort && findPort(context, ref.localId);
    const names = isPort
      ? !signalSpan && exactPort ? [ref.localId]
        : template.portNetNames.get(ref.localId) || (exactPort ? [ref.localId] : [])
      : netEndpointNames(context, ref.localId, signalSpan);
    let matched = false;
    const coverage = [];
    for (const name of names || []) {
      if (!budget.scan(1)) return;
      const boundary = isPort && findPort(context, name);
      const state = boundary ? port(context, boundary) : net(context, name);
      if (!matchesSpan(signalSpan, context, state.reference)) continue;
      matched = true;
      if (isPort && !knownDirection(boundary?.direction)) yield { issue: "unknown-port-direction", state };
      else if (isPort || template.connections.has(name)) {
        if (signalSpan) coverage.push(rangeOf(state.reference));
        yield { state };
      }
      else yield { issue: "unconnected-net", state };
    }
    if (!matched) yield { issue: signalSpan ? "unresolved-signal-range" : "missing-terminal" };
    else if (signalSpan && !coversSpan(coverage, signalSpan)) yield { issue: "unresolved-signal-range" };
  }

  function* neighbors(state, forward, mayCross) {
    if (state.kind === "net") yield* fromNet(state, forward);
    else if (state.kind === "port") yield* fromPort(state, forward, mayCross);
    else if (state.kind === "pin") yield* fromPin(state, forward, mayCross);
    else for (const descriptor of forward ? state.outputs : state.inputs) yield link(pin(state.context, state.cell, descriptor), "logic");
  }

  function* fromNet(state, forward) {
    const { context, localId } = state;
    const connections = context.template.connections.get(localId);
    for (const uncertain of context.facts?.uncertainPins.get(localId) || []) {
      const cell = context.template.cellByInstance.get(uncertain.instance);
      yield { issue: uncertain.code, state: pin(context, cell, uncertain.pin) };
    }
    if (!connections) return;
    if (connections.drivers.length > 1) {
      yield { issue: "multiple-drivers", state };
      return;
    }
    const endpoints = forward ? connections.loads : connections.drivers;
    if (!forward && !endpoints.length && !state.reference?.literal && state.reference?.kind !== "literal") {
      yield { issue: "missing-driver", state };
      return;
    }
    for (const endpoint of endpoints) {
      if (endpoint.kind === "assign") yield link(net(context, endpoint.aliasNet));
      else if (endpoint.kind === "port") {
        const boundary = findPort(context, endpoint.localId);
        if (boundary && knownDirection(boundary.direction)) yield link(port(context, boundary));
        else yield { issue: "unknown-port-direction", state };
      } else {
        const cell = context.template.cellByInstance.get(endpoint.localId);
        const index = cell && cellIndex(context, cell);
        const descriptor = index?.bySlot.get(endpoint.terminalId);
        if (usablePin(context, descriptor)) yield link(pin(context, cell, descriptor));
        else yield { issue: "unverified-terminal", state };
      }
    }
  }

  function* fromPort(state, forward, mayCross) {
    const { context, endpoint } = state;
    const input = endpoint.direction === "input";
    if (input === forward) {
      yield link(net(context, endpoint.name));
      return;
    }
    const path = context.occurrencePath;
    if (!path.length) return;
    if (!mayCross) {
      yield { issue: "crossed-level-limit", state };
      return;
    }
    const parent = readContext(path.slice(0, -1));
    const instance = parent?.template.cellByInstance.get(path.at(-1));
    const candidates = instance && cellIndex(parent, instance)?.byChildNet.get(endpoint.name);
    let matched = false;
    for (const descriptor of candidates || []) {
      if (usablePin(parent, descriptor) && descriptor.direction === endpoint.direction) {
        matched = true;
        yield link(pin(parent, instance, descriptor), "boundary");
      }
    }
    if (!matched) yield { issue: "unresolved-port-binding", state };
  }

  function* fromPin(state, forward, mayCross) {
    const { context, cell, descriptor } = state;
    if (!usablePin(context, descriptor)) {
      yield { issue: "unverified-terminal", state };
      return;
    }
    if ((descriptor.direction === "output") === forward) {
      if (descriptor.net) yield link(net(context, descriptor.net));
      else yield { issue: descriptor.connectionIssue || "unconnected-terminal", state };
      return;
    }
    if (cell.childModuleName) {
      const target = childNet(context, descriptor);
      if (!mayCross) {
        yield { issue: "crossed-level-limit", state };
      } else if (!target) {
        yield { issue: "unresolved-port-binding", state };
      } else if (context.moduleAncestry.includes(cell.childModuleName)) {
        yield { issue: "recursive-hierarchy", state };
      } else {
        const child = readContext([...context.occurrencePath, cell.instance]);
        const boundary = child && findPort(child, target);
        if (boundary?.direction === descriptor.direction) yield link(port(child, boundary), "boundary");
        else yield { issue: "unresolved-port-binding", state };
      }
      return;
    }
    const index = cellIndex(context, cell);
    if (!index) return;
    index.proof ??= leafProof(context, cell, index, budget);
    if (index.proof.issue) yield { issue: index.proof.issue, state };
    for (const group of (forward ? index.proof.fromInput : index.proof.fromOutput).get(descriptor) || []) {
      yield link(intern(context, "logic", cell.instance, group.key, { cell, ...group }), "logic");
    }
    if (!forward && index.proof.unknownOutputs?.has(descriptor)) {
      yield { issue: "unverified-leaf-dependency", state };
    }
  }

  return { readContext, endpointStates, neighbors };
}

function netEndpointNames(context, localId, signalSpan) {
  const { connections, signalNetNames } = context.template;
  const exact = connections.has(localId) ? [localId] : [];
  if (!signalSpan) return exact.length ? exact : signalNetNames.get(localId);
  // A signal identifier can qualify the named conductor, but cannot replace
  // a different canonical net or widen an explicitly named physical lane.
  const rootName = context.facts?.rootsBySignalId.get(signalSpan.signalId);
  if (rootName && (localId === rootName || localId === signalSpan.signalId)) return signalNetNames.get(rootName) || exact;
  return exact;
}

function link(state, relation = "wire") {
  return { state, relation, crossings: Number(relation === "boundary") };
}

function rangeOf(reference) {
  const left = reference.left ?? reference.bitIndex ?? 0, right = reference.right ?? left;
  return [Math.min(left, right), Math.max(left, right)];
}

function matchesSpan(span, context, reference) {
  if (!span) return true;
  if (!reference?.rootName || context.facts?.getSignalId(reference.rootName) !== span.signalId) return false;
  const [low, high] = rangeOf(reference);
  return low >= Math.min(span.left, span.right) && high <= Math.max(span.left, span.right);
}

function coversSpan(coverage, span) {
  let next = Math.min(span.left, span.right);
  const end = Math.max(span.left, span.right);
  for (const [low, high] of coverage.sort((a, b) => a[0] - b[0])) {
    if (low > next) return false;
    if (high >= end) return true;
    if (high >= next) next = high + 1;
  }
  return false;
}

function leafProof(context, cell, index, budget) {
  const { input, output } = index.byDirection;
  const fromInput = new Map(), fromOutput = new Map(), unknownOutputs = new Set();
  const result = { fromInput, fromOutput, unknownOutputs };
  const semantics = context.facts?.leafSemantics.get(cell.instance);
  const builtin = semantics?.kind.source === "builtin" && semantics.builtinCell;
  const library = semantics?.kind.source === "library" && semantics.libraryCell;
  const model = cell.semantics?.dependencyModel;
  if (model === "sequential") return result;
  if (!model && !library && !builtin) {
    const unknown = cell.semantics?.kind === "blackbox" && !cell.operatorInfo?.recognized &&
      cell.semantics?.naming?.interface !== "incompatible";
    return { ...result, issue: unknown ? "blackbox-boundary" : "unverified-leaf-dependency" };
  }
  if (!output.length) return result;
  const groups = new Map(), scalar = cell.pins.every(pin => !pin.net || pin.actualWidth === 1);
  const connected = cell.pins.length === input.length + output.length && cell.pins.every(pin => pin.net);
  const structural = connected && scalar && output.length === 1 && ["scalar", "scalar-operator", "rtlil"].includes(model);
  const lanes = connected && !scalar && laneDependencies(context, cell, model);
  const verified = new Map();
  for (const pin of input) append(verified, pin.rawName, pin);
  const effective = new Set(verified.keys());
  for (const descriptor of output) {
    if (!budget.scan(1)) return result;
    let dependencies = null;
    if (builtin) {
      if (scalar && builtin.status === "combinational" && Object.hasOwn(builtin.outputs, descriptor.rawName)) {
        dependencies = verifiedDependencies(builtin.outputs[descriptor.rawName], verified);
      }
    } else if (library) {
      const expression = Object.hasOwn(library.pins, descriptor.rawName) ? library.pins[descriptor.rawName]?.function : null;
      if (expression && scalar && !["three-state-or-inout", "unsupported-bundle"].includes(library.logic.status)) {
        let names;
        try { names = parseLibertyFunction(expression, effective).names; } catch { /* No proven dependency. */ }
        if (names) dependencies = verifiedDependencies(names, verified);
      }
    } else if (structural) dependencies = input;
    else if (lanes) dependencies = lanes.get(descriptor);
    if (!dependencies) {
      unknownOutputs.add(descriptor);
      continue;
    }
    if (!dependencies.length) continue;
    const key = JSON.stringify(dependencies.map(pin => pin.slot));
    if (!groups.has(key)) {
      const group = { key, inputs: dependencies, outputs: [] };
      groups.set(key, group);
      for (const dependency of dependencies) append(fromInput, dependency, group);
    }
    const group = groups.get(key);
    group.outputs.push(descriptor);
    append(fromOutput, descriptor, group);
  }
  if (unknownOutputs.size) result.issue = "unverified-leaf-dependency";
  return result;
}

function verifiedDependencies(names, inputs) {
  return names.every(name => inputs.get(name)?.length === 1 && inputs.get(name)[0].net)
    ? names.map(name => inputs.get(name)[0]) : null;
}

// Match formal intervals, not net indices or slot ordinals. Two second
// slots can start at different bits when a connection contains a wide slice.
// Only existing slots are indexed, including for whole, unexpanded buses.
function laneDependencies(context, cell, model) {
  const { family, ports } = cell.operatorInfo || {};
  const mux = model === "mux" || model === "rtlil" && family === "MUX";
  if (!mux && model !== "bitwise" && !(model === "rtlil" && ["AND", "OR", "XOR"].includes(family))) return null;
  const byName = new Map(), data = new Map(), results = new Map(), controls = [];
  for (const pin of cell.pins) append(byName, pin.rawName, pin);
  if (!context.facts || byName.size !== ports?.length) return null;
  const position = pin => context.facts.pinPositions.get(pin) ?? 0;
  let dataCount = 0, outputCount = 0, selectWidth = 0, laneWidth;
  for (const port of ports) {
    const pins = byName.get(port.name);
    if (!pins || !pins.every(pin => pin.direction === port.direction)) return null;
    const select = port.direction === "input" && port.role === "select";
    if (select) selectWidth += pins[0].actualWidth;
    else {
      laneWidth ??= pins[0].actualWidth;
      if (pins[0].actualWidth !== laneWidth) return null;
      if (port.direction === "output") outputCount++;
      else if (port.role === "data") dataCount++;
      else return null;
    }
    let offset = 0, previous = -1;
    for (const pin of pins.sort((a, b) => position(a) - position(b))) {
      const width = context.facts.references.get(pin.net)?.width;
      if (!Number.isSafeInteger(width) || width <= 0 || position(pin) <= previous) return null;
      previous = position(pin);
      const interval = offset + ":" + width;
      if (select) controls.push(pin);
      else if (port.direction === "output") results.set(pin, interval);
      else append(data, interval, pin);
      offset += width;
    }
    if (offset !== pins[0].actualWidth) return null;
  }
  if (outputCount !== 1 || !dataCount || (mux ? dataCount < 2 || selectWidth !== Math.ceil(Math.log2(dataCount)) : selectWidth)) return null;
  const dependencies = new Map();
  for (const [pin, interval] of results) {
    const lane = data.get(interval);
    if (lane?.length === dataCount) dependencies.set(pin, mux ? [...lane, ...controls] : lane);
  }
  return dependencies;
}
