import { aigBindingFor, aigDefinitionRef, aigMatchLabel, aigMatchRank, aigSignalText } from "../../contracts/aig_identity.js";

const queryCache = new WeakMap();
const lastSearch = new WeakMap();

export function createAigQuery(model, analysis) {
  const existing = queryCache.get(model);
  if (existing?.analysis === analysis) return existing.query;
  const nodeById = new Map(model.nodes.map((node) => [node.id, node]));
  const edgeById = new Map(model.edges.map((edge) => [edge.id, edge]));
  const titleDetails = new Map();
  let mappingPositions;
  const incomingEdges = (id) => (analysis.incoming[id] || []).map((edgeId) => edgeById.get(edgeId));
  const outgoingEdges = (id) => (analysis.outgoing[id] || []).map((edgeId) => edgeById.get(edgeId));
  const query = Object.freeze({
    nodeById, edgeById,
    criticalNodes: new Set(analysis.criticalNodes),
    criticalEdges: new Set(analysis.criticalEdges),
    objectFilter: createAigObjectFilter,
    getObject(id) { return nodeById.get(id) || edgeById.get(id) || null; },
    mappingIndex(id, binding) {
      if (!id || binding && binding.signalId === undefined) return -1;
      const node = nodeById.get(id);
      if (!node?.nameMappings?.length) return -1;
      // A restored row is a hint. Require the same evidence in this document,
      // including the signal's use (driver or PO) and its polarity.
      const row = binding ? aigBindingFor(node, binding)
        : node.primaryNameMapping || (node.nameMappings.length === 1 ? node.nameMappings[0] : null);
      if (!row) return -1;
      if (!mappingPositions) {
        mappingPositions = new Map();
        model.nameMappings.forEach((item, i) => mappingPositions.set(item, i));
      }
      return mappingPositions.get(row) ?? -1;
    },
    objectTitle(id, label) {
      const node = nodeById.get(id);
      if (!node) return label || id;
      // Connections can repeat a high-fanout driver many times. Read its source
      // aliases once per immutable model, not once for every displayed edge.
      if (!titleDetails.has(id)) titleDetails.set(id, aigSourceTitleDetails(node));
      return [label ?? node.description ?? node.label, ...titleDetails.get(id)].join("\n");
    },
    incomingEdges, outgoingEdges,
    connections(id, { idsOnly = false } = {}) {
      if (!nodeById.has(id)) return { incoming: [], outgoing: [] };
      if (idsOnly) return { incoming: analysis.incoming[id] || [], outgoing: analysis.outgoing[id] || [] };
      return { incoming: incomingEdges(id), outgoing: outgoingEdges(id) };
    }
  });
  queryCache.set(model, { analysis, query });
  return query;
}

function aigSourceTitleDetails(node) {
  const definition = aigDefinitionRef(node);
  const source = definition && (definition.id !== node.label || definition.inverted)
    ? [`Source: ${definition.id}${definition.inverted ? " (inverted)" : ""}`] : [];
  const names = node.nameMappings?.slice(0, 8).map((row) => `${row.signalId}: ${row.name}${row.inverted ? " (inverted)" : ""}`) || [];
  const generated = node.sourceRefs?.find((ref) => ref.generatedFor);
  return [...source, ...names, ...(generated ? [`Generated for .names ${generated.generatedFor}`] : [])];
}

export function getAigObject(model, id) {
  let cached = queryCache.get(model);
  if (!cached) {
    cached = { objects: new Map([...model.nodes, ...model.edges].map((object) => [object.id, object])) };
    queryCache.set(model, cached);
  }
  return cached.query?.getObject(id) || cached.objects?.get(id) || null;
}

export function buildAigSearchIndex(model) {
  return Object.freeze(model.nodes.map((node) => {
    const definition = aigDefinitionRef(node);
    return Object.freeze({
      id: node.id, kind: node.kind, label: node.label, canFocus: true,
      ...(definition && definition.id !== node.label ? { detail: `${definition.id} → ${node.id}` } : {}),
      sourceIds: Object.freeze(node.sourceRefs.map((ref) => ref.id)),
      sourceRefs: node.sourceRefs, nameMappings: node.nameMappings, primaryNameMapping: node.primaryNameMapping,
      text: ["", node.id, node.label, ...node.sourceRefs.flatMap((ref) => [ref.id, ref.label]),
        ...(node.nameMappings || []).map((row) => row.name), ""].join("\n").toLowerCase()
    });
  }));
}

export function searchAigIndex(index, query = "", limit = 100) {
  const rows = aigSearchWindow(index, query, limit);
  return Array.from({ length: rows.length }, (_, i) => rows.at(i));
}

// Keep references to indexed entries. Construct mapped labels, aliases
// and binding lists only for the rows the caller actually reads.
export function aigSearchWindow(index, query = "", limit = index.length) {
  const term = String(query).trim().toLowerCase();
  const count = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : index.length;
  if (!term || !count) return { length: Math.min(count, index.length), at: i => browseEntry(index[i]) };
  const words = [...new Set(term.split(/\s+/))];
  const groups = Array.from({ length: 7 }, () => []);
  let total = 0;
  const field = "\n" + term + "\n";
  // Refining an all-words search can only remove hits. Keep one complete
  // candidate list in index order, since exact ranks change while typing.
  const previous = lastSearch.get(index);
  const candidates = previous && term.startsWith(previous.term) ? previous.entries : index;
  const entries = count >= index.length && Object.isFrozen(index) ? [] : null;
  for (const entry of candidates) {
    const rank = entry.text.includes(field) ? exactHitRank(entry, term) : 6;
    if (groups[rank].length === count || (rank === 6 && !words.every(word => entry.text.includes(word)))) continue;
    groups[rank].push(entry);
    entries?.push(entry);
    total++;
    if (groups[0].length === count) break;
  }
  if (entries) lastSearch.set(index, { term, entries: total === index.length ? index : entries });
  const length = Math.min(count, total);
  return { length, at(i) {
    if (i < 0 || i >= length) return;
    for (const [rank, group] of groups.entries()) {
      if (i >= group.length) { i -= group.length; continue; }
      return describeHit(group[i], term, words, rank);
    }
  } };
}

function browseEntry(entry) {
  if (!entry?.primaryNameMapping) return entry;
  const named = describeBindings(entry, [entry.primaryNameMapping]);
  return { ...named, label: entry.label, detail: `${entry.primaryNameMapping.name} · ${named.detail}` };
}

// Objects is sorted by the matched label. Only the visible rows need the
// complete alias evidence, polarity text and canonical identity description.
function createAigObjectFilter(term) {
  const field = "\n" + term + "\n";
  const words = [...new Set(term.split(/\s+/))];
  return {
    matches(entry) {
      const text = entry.text ?? aigSignalText(entry).toLowerCase();
      for (const word of words) if (!text.includes(word)) return false;
      return true;
    },
    sortLabel(entry) {
      const ref = entry.text.includes(field) ? hitBindings(entry, term, words)[0] : partialBinding(entry, words);
      return ref?.name || ref?.label || ref?.id || entry.label;
    },
    describe(entry) {
      if (!term) return browseEntry(entry);
      return describeHit(entry, term, words, entry.text.includes(field) ? exactHitRank(entry, term) : 6);
    }
  };
}

function exactHitRank(entry, term) {
  const source = entry.sourceRefs.find(ref => ref.id.toLowerCase() === term ||
    ref.id !== ref.label && ref.label?.toLowerCase() === term);
  const mapping = entry.nameMappings?.find(row => row.name.toLowerCase() === term);
  const alias = source ? source.alias : mapping && mapping !== entry.primaryNameMapping;
  return aigMatchRank(term, { kind: alias ? null : entry.kind, sourceId: source?.id ?? source?.label,
    mappedName: mapping?.name, internalId: entry.id, label: entry.label });
}

function describeHit(entry, term, words, rank) {
  // A label can identify a specific source even at partial rank (ABC DOT).
  // Only skip exact binding resolution when no field equals the search text.
  const exact = rank !== 6 || entry.text.includes("\n" + term + "\n");
  const hit = describeBindings(entry, exact ? hitBindings(entry, term, words) : partialBindings(entry, words));
  const match = aigMatchLabel(rank);
  return match ? { ...hit, detail: [match, hit.detail || hit.id].join(" · ") } : hit;
}

function hitBindings(entry, term, words) {
  const mappings = entry.nameMappings || [];
  const exact = (text) => typeof text === "string" && text.toLowerCase() === term;
  // The binding selected by Enter must explain the node's winning field.
  // A different alias may have mapped its name to the exact source ID.
  const matches = [], byName = [], mappedIds = new Set();
  for (const row of mappings) {
    if (exact(row.signalId)) {
      matches.push(row);
      mappedIds.add(row.signalId);
    } else if (exact(row.name)) byName.push(row);
  }
  for (const ref of entry.sourceRefs) {
    if (exact(ref.id)) {
      if (!mappedIds.has(ref.id)) matches.push(ref);
    } else if (ref.id !== ref.label && exact(ref.label)) byName.push(ref);
  }
  if (matches.length || byName.length) return matches.concat(byName);
  if (exact(entry.id) || exact(entry.label)) return entry.primaryNameMapping ? [entry.primaryNameMapping] : [];
  return partialBindings(entry, words);
}

function partialBindings(entry, words) {
  const ref = partialBinding(entry, words);
  return ref ? [ref] : [];
}

function partialBinding(entry, words) {
  for (const mapping of entry.nameMappings || []) {
    if (matchesWords(mapping.signalId, mapping.name, words)) return mapping;
  }
  for (const ref of entry.sourceRefs) {
    if (matchesWords(ref.id, ref.label, words)) return ref;
  }
}

function matchesWords(signal, name, words) {
  let title;
  const source = signal.toLowerCase();
  for (const word of words) {
    if (source.includes(word)) continue;
    title ??= name?.toLowerCase() || "";
    if (!title.includes(word)) return false;
  }
  return true;
}

// Different source names, including inverted aliases, may designate one
// canonical node. Keep that node selectable once and identify matching uses.
function describeBindings(entry, bindings) {
  if (!bindings.length) return entry;
  const first = bindings[0];
  const origins = bindings.slice(0, 3).map((ref) => (ref.signalId || ref.id) +
    (ref.inverted ? " (inverted)" : "") + (ref.conflict ? ` / ${ref.name} (conflicting names)` : ""));
  if (bindings.length > origins.length) origins.push(`+${bindings.length - origins.length} more`);
  return { ...entry, bindings, label: first.name || first.label || first.id, detail: `${origins.join(", ")} → ${entry.id}` };
}
