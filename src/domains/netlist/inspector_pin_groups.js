import { formatConnectionRange } from "../../analysis/signal_connection_summaries.js";

// The exact table remains available if a legacy record, duplicate pin
// declaration or failed signal query prevents unambiguous grouping.
export function groupInspectorPins(inspection, rows, displayGraph) {
  if (!inspection.pinSignals?.length) return;
  const groups = new Map(), evidence = inspection.pinGroupEvidence;
  for (const signal of inspection.pinSignals) {
    if (!signal.rawPin || groups.has(signal.rawPin)) return;
    groups.set(signal.rawPin, { signal, slots: [] });
  }
  for (const [index, row] of rows.entries()) {
    const group = groups.get(row.rawPin);
    if (!group || row.direction !== group.signal.direction) return;
    group.slots.push(evidence?.linked?.[index] === false ? { ...row, netTarget: null } : row);
  }
  if ([...groups.values()].some(group => !group.slots.length)) return;
  const displayed = displayGraph?.busProjection?.displayNodeIds;
  return [...groups.values()].map(({ signal, slots }) => {
    const nets = groupNets(slots, evidence?.netSpans);
    const peerTargets = groupPeers(slots, evidence?.terminals, displayed, inspection.portLabels);
    const details = slots.length > 1 || slots.some(row => row.connectionRepetitions?.length);
    return {
      ...signal, key: JSON.stringify(["pin", signal.rawPin]), net: signal.name,
      ...(nets.length === 1 && { netTarget: nets[0] }),
      ...(nets.length > 1 && { netTargets: nets }),
      peerTargets, peers: peerTargets.map(target => target.label).join(", ") || "-",
      ...(details && { bitDetails: slots })
    };
  });
}

// Keep target scope and names structural. In particular, brackets and
// slashes in an escaped identifier cannot establish a bus relationship.
function identity(target, id) {
  return JSON.stringify([target.moduleName, target.rootModuleName, target.occurrencePath, id,
    target.terminalId, target.signalRange]);
}

function groupPeers(slots, terminals, displayed, labels) {
  const peers = new Map();
  for (const row of slots) {
    for (const peer of row.peerTargets || []) {
      let target = peer;
      // A scoped Provider link must round-trip as one of its exact targets.
      if (slots.length > 1 && !peer.moduleName && !peer.signalRange) {
        const terminal = terminals?.[peer.id]?.[peer.terminalId];
        const port = labels?.[peer.id];
        if (terminal?.rawPin && terminal.rawPin !== peer.terminalId) {
          target = { ...peer, terminalId: terminal.rawPin, label: terminal.label };
        } else if (port?.declaration && displayed && Object.hasOwn(displayed, peer.id)) {
          target = { ...peer, id: displayed[peer.id], label: port.declaration };
        }
      }
      // A single lane on another cell must still point at that lane. A
      // shared pin/port becomes a group target only for distinct members.
      const key = identity(target, target.terminalId || target.portKind ? target.id : [target.id, target.label]);
      const previous = peers.get(key);
      if (!previous) peers.set(key, peer);
      else if (previous.id !== peer.id || previous.terminalId !== peer.terminalId) peers.set(key, target);
    }
  }
  return [...peers.values()];
}

function groupNets(slots, spans) {
  const nets = new Map();
  let run;
  const append = target => nets.set(identity(target, target.name), target);
  function flush() {
    if (!run) return;
    const { target, signalId, left, right, root, count } = run;
    const bits = formatConnectionRange(left, right);
    const label = root + (root.startsWith("\\") ? " " : "") + bits;
    // A compact edge has its own canonical key. Keep it even when its
    // display label needs the width suffix.
    if (count === 1) append(left === right ? target : { ...target, label });
    else append({ ...target, name: signalId + bits, label, signalRange: { signalId, left, right } });
    run = null;
  }
  for (const row of slots) {
    const target = row.netTarget;
    const span = target && spans?.[target.name];
    const root = span?.rootDisplayName || span?.rootName;
    if (!root || !span.signalId || !Number.isSafeInteger(span.left) || !Number.isSafeInteger(span.right) ||
        target.moduleName || target.signalRange || row.netTargets?.length || row.connectionRepetitions?.length) {
      flush();
      for (const net of row.netTargets || (target ? [target] : [])) append(net);
      continue;
    }
    const { signalId, left, right } = span;
    const step = Math.sign(right - left);
    const gap = run && left - run.right;
    if (!run || run.signalId !== signalId || run.root !== root || Math.abs(gap) !== 1 ||
        (run.step && run.step !== gap) || (step && step !== gap) ||
        !Number.isSafeInteger(row.sequenceIndex) || row.sequenceIndex !== run.nextSlot) {
      flush();
      run = { target, signalId, root, left, step, count: 0 };
    } else run.step = gap;
    run.count++;
    run.right = right;
    run.nextSlot = row.sequenceIndex + Math.abs(left - right) + 1;
  }
  flush();
  return [...nets.values()];
}
