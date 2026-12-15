import { querySignalSequence } from "./signal_sequence.js";
import { SIGNAL_INTERVAL_POLICY } from "./signal_interval_index.js";
import { exceededRecordBudget } from "./connection_record_budget.js";

export function createGraphSignalConnections(module, resolver) {
  const ranged = (entity) => entity.range || entity.rangeExpression;
  const compound = (connection) => connection && connection.kind !== "reference";
  const enabled = module.nets.some(ranged) || module.ports.some(ranged) ||
    module.assigns.some((assign) => compound(assign.lhsConnection) || compound(assign.rhsConnection)) ||
    module.cells.some((cell) => cell.pins.some((pin) => compound(pin.connection)));
  if (!enabled) return null;
  const drivers = [], loads = [], aliases = [], wiring = [], diagnostics = [], signalIds = new Map();
  const maximumRecords = SIGNAL_INTERVAL_POLICY.maximumRecords;
  let limited = false, diagnosticsTruncated = false;
  const push = (list, value) => {
    if (drivers.length + loads.length + aliases.length + wiring.length < maximumRecords) list.push(value);
    else limited = true;
  };
  const range = ({ rootName, left, right }) => {
    const signalId = resolver.getSignalId(rootName);
    signalIds.set(rootName, signalId);
    return { signalId, left: left ?? 0, right: right ?? 0 };
  };
  const rememberWiringSignals = (segment) => {
    if (segment.kind === "reference") range(segment);
    else if (segment.kind === "concat") segment.items.forEach(rememberWiringSignals);
    else if (segment.kind === "repeat" || segment.kind === "slice") rememberWiringSignals(segment.item);
  };
  const report = (code, reason, span) => {
    if (diagnostics.length >= SIGNAL_INTERVAL_POLICY.maximumDiagnostics) {
      diagnosticsTruncated = true;
      return;
    }
    diagnostics.push({ code, severity: "warning", moduleName: module.name,
      reason, span, partial: true, message: "Some connection intervals could not be resolved" });
  };

  function addTerminal(interval, endpoint, direction, sequencePosition, width) {
    if (!["input", "output", "inout"].includes(direction)) return;
    const id = JSON.stringify([endpoint.kind, endpoint.nodeId, endpoint.rawPin, sequencePosition]);
    const source = { signalId: id, left: sequencePosition, right: sequencePosition + width - 1 };
    const entry = { ...interval, id, source, endpoint: { ...endpoint, sequencePosition, width } };
    if (direction === "output" || direction === "inout") push(drivers, entry);
    if (direction === "input" || direction === "inout") push(loads, entry);
  }
  return {
    addPort(declaration, port, node) {
      if (limited) return;
      const sequence = resolver.getPortSequence(declaration);
      if (sequence.kind !== "reference" || sequence.reason) return;
      const bit = port.bitIndex;
      const interval = bit === undefined ? range(sequence) : { ...range(sequence), left: bit, right: bit };
      const direction = node.kind === "input" ? "output" : "input";
      addTerminal(interval, { nodeId: node.id, pin: port.displayName, rawPin: declaration.name, kind: node.kind,
        displayName: port.displayName, boundary: declaration.direction === "inout" }, direction, 0,
      bit === undefined ? sequence.width : 1);
    },
    addPin(node, pin, endpoints, direction) {
      if (limited) return;
      const sequence = resolver.getPinSequence(pin);
      if (!Number.isSafeInteger(sequence.width) || sequence.width < 1 || sequence.reason) return;
      const detailed = endpoints.length > 1, rawPin = pin.pin;
      const endpoint = { nodeId: node.id, pin: detailed ? rawPin : endpoints[0]?.pin || pin.pinDisplayName || rawPin,
        rawPin, detailed, kind: "cell", displayName: pin.pinDisplayName || rawPin };
      const pending = [{ sequence, position: 0, repeats: [] }];
      let steps = 0;
      pinRuns: for (let cursor = 0; cursor < pending.length && !limited; cursor++) {
        if (++steps > SIGNAL_INTERVAL_POLICY.maximumQuerySteps) {
          report("connection-interval-incomplete", "sequence-segment-budget", sequence.span); break;
        }
        const item = pending[cursor];
        const queried = querySignalSequence(item.sequence, {
          maximumSegments: Math.min(SIGNAL_INTERVAL_POLICY.maximumSegments, SIGNAL_INTERVAL_POLICY.maximumQuerySteps - steps)
        });
        if (queried.issue) report("connection-interval-incomplete", queried.issue, sequence.span);
        for (const { segment, sequencePosition } of queried.runs) {
          if (++steps > SIGNAL_INTERVAL_POLICY.maximumQuerySteps) {
            report("connection-interval-incomplete", "sequence-segment-budget", sequence.span); break pinRuns;
          }
          const position = item.position + sequencePosition;
          if (segment.kind === "reference") {
            // Keep one interval per source lane even for nested replication.
            // Counts and strides describe all copies without enumerating bits.
            const repeated = item.repeats.length ? { repeat: { ...item.repeats[0],
              ...(item.repeats.length > 1 ? { nested: item.repeats.slice(1) } : {}) } } : {};
            addTerminal(range(segment), { ...endpoint, ...repeated }, direction, position, segment.width);
            if (limited) break pinRuns;
          } else if (segment.kind === "repeat") {
            if (item.repeats.length >= SIGNAL_INTERVAL_POLICY.maximumAliasDepth || pending.length >= SIGNAL_INTERVAL_POLICY.maximumQuerySteps) {
              report("connection-interval-incomplete", "sequence-segment-budget", sequence.span); break pinRuns;
            }
            pending.push({ sequence: segment.item, position,
              repeats: [...item.repeats, { count: segment.count, width: segment.item.width }] });
          }
        }
      }
    },
    addAssign(assign, sourceId) {
      if (limited) return;
      const resolved = resolver.getAssignSequence(assign);
      if (!resolved) return;
      if (resolved.issue) {
        report("connection-assignment-unresolved", resolved.issue, assign.span);
        return;
      }
      for (const { lhs, rhs, position, sourcePosition, sourceWidth, discardedPrefix, extension, repeated } of resolved.connections) {
        const id = JSON.stringify([sourceId, position, lhs.rootName, lhs.left, lhs.right]);
        const segment = { id, assignmentId: sourceId, lhs: range(lhs), position, sourcePosition, sourceWidth, discardedPrefix };
        if (rhs.kind === "reference" && !extension && !repeated) push(aliases, { ...segment, rhs: range(rhs) });
        else {
          rememberWiringSignals(rhs);
          push(wiring, { ...segment, rhs, ...(extension && { extension }), ...(repeated && { repeated }), span: assign.span });
        }
      }
    },
    finish() {
      if (limited) {
        const recordBudget = exceededRecordBudget("collection", maximumRecords, maximumRecords, maximumRecords + 1);
        if (diagnostics.length >= SIGNAL_INTERVAL_POLICY.maximumDiagnostics) {
          diagnostics.pop();
          diagnosticsTruncated = true;
        }
        diagnostics.push({ code: "interval.record-limit", operation: "netlist.connections.collect",
          severity: "warning", moduleName: module.name, recordBudget,
          reason: "connection-record-budget", partial: true, message: "Connection interval budget exceeded" });
        return { drivers: [], loads: [], aliases: [], wiring: [], conflicts: [], signalIds: {}, diagnostics, recordBudget,
          ...(diagnosticsTruncated && { diagnosticsTruncated }) };
      }
      const { conflicts, truncated } = findOverlappingDrivers(drivers, aliases, wiring);
      if (truncated) report("connection-interval-incomplete", "drive-conflict-budget");
      const signalRanges = new Map(), declarations = new Map();
      for (const [name, id] of signalIds) {
        const range = resolver.getDeclarationRange(name);
        if (range?.width > 1) {
          signalRanges.set(id, { msb: range.msb, lsb: range.lsb, width: range.width });
          const declaration = resolver.getSignalDeclaration(name);
          if (declaration) declarations.set(id, declaration);
        }
      }
      return { drivers, loads, aliases, wiring, conflicts, signalIds: Object.fromEntries(signalIds),
        signalRanges: Object.fromEntries(signalRanges), declarations: Object.fromEntries(declarations), diagnostics,
        ...(diagnosticsTruncated && { diagnosticsTruncated }) };
    }
  };
}

function findOverlappingDrivers(drivers, aliases, wiring) {
  const bySignal = new Map(), conflicts = [];
  let truncated = false;
  for (const interval of [...drivers, ...aliases.map(({ lhs }) => lhs), ...wiring.map(({ lhs }) => lhs)]) {
    if (!bySignal.has(interval.signalId)) bySignal.set(interval.signalId, []);
    bySignal.get(interval.signalId).push(interval);
  }
  for (const signalId of [...bySignal.keys()].sort()) {
    const records = bySignal.get(signalId);
    if (records.length < 2) continue;
    const boundaries = [];
    for (const { left, right } of records) {
      boundaries.push([Math.min(left, right), true], [Math.max(left, right), false]);
    }
    boundaries.sort((a, b) => a[0] - b[0]);
    let active = 0, previous = null;
    for (let cursor = 0; cursor < boundaries.length;) {
      const position = boundaries[cursor][0];
      if (previous !== null && position - previous > 1) append(previous + 1, position - 1, active);
      let closing = 0;
      for (; cursor < boundaries.length && boundaries[cursor][0] === position; cursor++) {
        if (boundaries[cursor][1]) active++;
        else closing++;
      }
      append(position, position, active);
      active -= closing;
      previous = position;
    }
    function append(left, right, driverCount) {
      if (driverCount < 2) return;
      const last = conflicts.at(-1);
      if (last?.signalId === signalId && last.driverCount === driverCount && left - last.right === 1) {
        last.right = right;
      } else if (conflicts.length < SIGNAL_INTERVAL_POLICY.maximumDiagnostics) {
        conflicts.push({ signalId, left, right, driverCount });
      } else truncated = true;
    }
  }
  return { conflicts, truncated };
}
