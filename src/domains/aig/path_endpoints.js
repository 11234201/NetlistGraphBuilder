import { aigDefinitionRef, aigMatchRank, aigMatchLabel } from "../../contracts/aig_identity.js";
import { checkPathBudget } from "../../analysis/path_query.js";

const catalogs = new WeakMap();
const scheduling = new WeakMap();
const IMMEDIATE_OBJECTS = 500;
const SLICE_SIZE = 256;

// A single PI can own thousands of folded source aliases. For a small
// model, inspect only array lengths, once. Never walk a large source here.
export function needsSlicedAigEndpoints(model) {
  let count = model.nodes.length + model.edges.length;
  if (count > IMMEDIATE_OBJECTS) return true;
  if (scheduling.has(model)) return scheduling.get(model);
  for (const node of model.nodes) {
    count += (node.sourceRefs?.length || 0) + (node.nameMappings?.length || 0);
    if (count > IMMEDIATE_OBJECTS) break;
  }
  const large = count > IMMEDIATE_OBJECTS;
  scheduling.set(model, large);
  return large;
}

export function aigEndpointKey(node, ref) {
  const signal = ref.signalId || ref.id, name = ref.name || ref.label || signal;
  return JSON.stringify([node.id, signal, name, Boolean(ref.inverted), ref.usage || node.kind]);
}

// Search never needs graph arcs or the distance index. Publish a catalog only
// once it is complete, even if a replacement query interrupts construction.
export function* buildAigEndpoints(model) {
  if (catalogs.has(model)) return catalogs.get(model);
  const endpoints = new Map();
  const base = model.nodes.length + model.edges.length;
  checkPathBudget(base);
  let examined = 0;
  for (const node of model.nodes) {
    const definition = aigDefinitionRef(node);
    const primary = node.primaryNameMapping;
    const label = primary?.name || definition?.id || node.label || node.id;
    const ids = [node.id];
    function add(key, title, copyName, sourceId, mappedName, usage, inverted, ref) {
      // The canonical row accepts both its mapped label and its short source
      // label. Collapse only its defining reference, never a folded alias.
      const equivalent = ref && (ref === primary && title === label || ref === definition &&
        (title === label || title === node.label) && (!primary ||
          primary.signalId === ref.id && primary.inverted === Boolean(ref.inverted)));
      const detail = [node.kind, node.id, usage, inverted && "inverted"].filter(Boolean).join(" · ");
      const searchable = [title, detail, node.label, sourceId, mappedName].filter(Boolean).join(" ").toLowerCase();
      endpoints.set(key, { key, label: title, kind: detail, copyName, starts: ids, ends: ids, displayId: node.id,
        nodeKind: sourceId && definition?.id !== sourceId ? null : node.kind,
        shortLabel: node.label, sourceId, mappedName, searchable,
        ...(ref && { binding: ref, reportIdentity: detail + (ref.inverted ? " · inverted" : " · positive") }),
        ...(equivalent && { equivalentKey: node.id }) });
      checkPathBudget(base + endpoints.size);
    }
    add(node.id, label, label, definition?.id, primary?.name, null, definition?.inverted);
    if (++examined % SLICE_SIZE === 0) yield;
    for (const refs of [node.sourceRefs, node.nameMappings]) for (const ref of refs || []) {
      const signal = ref.signalId || ref.id, name = ref.name || ref.label || signal;
      add(aigEndpointKey(node, ref), name + (name !== signal ? " / " + signal : "") +
        (ref.inverted ? " (inverted)" : ""), name, signal, ref.name, ref.usage, false, ref);
      if (++examined % SLICE_SIZE === 0) yield;
    }
  }
  catalogs.set(model, endpoints);
  return endpoints;
}

export function completeEndpointRead(iterator) {
  let step;
  do { step = iterator.next(); } while (!step.done);
  return step.value;
}

export function* rankAigEndpoints(endpoints, text) {
  const term = text.trim().toLowerCase(), words = [...new Set(term.split(/\s+/))];
  const groups = Array.from({ length: 7 }, () => []);
  let scanned = 0;
  if (term) for (const entry of endpoints.values()) {
    if (words.every(word => entry.searchable.includes(word))) {
      const rank = aigMatchRank(term, { sourceId: entry.sourceId, mappedName: entry.mappedName, kind: entry.nodeKind,
        internalId: entry.displayId, label: entry.shortLabel });
      groups[rank].push(entry);
    }
    if (++scanned % SLICE_SIZE === 0) yield;
  }
  return {
    scanned,
    *rows(offset = 0) {
      for (const [rank, group] of groups.entries()) {
        if (offset >= group.length) { offset -= group.length; continue; }
        const match = aigMatchLabel(rank);
        for (let i = offset; i < group.length; i++) {
          const { key, label, kind, displayId, equivalentKey } = group[i];
          const detail = equivalentKey ? kind + " · source reference" : kind;
          yield { key, label, kind: match ? detail + " · " + match : detail, displayId };
        }
        offset = 0;
      }
    }
  };
}
