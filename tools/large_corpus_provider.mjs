import { stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { normalizeProviderParams, PROVIDER_LIMITS, PROVIDER_PROTOCOL, PROVIDER_PROTOCOL_VERSION } from "../src/contracts/data_provider.js";

// Read-only Node 24 adapter for the structural SQLite index, revision 1.
// It searches cell and module names and traces directed scalar connections
// between cells in one occurrence. Queries never flatten the design. Hierarchy
// uses canonical instance paths, with no splitting of displayed Verilog names.
// Whole is bounded to 2,048 cells and 16,384 pins. Top ports, aliases,
// constants, expressions, unknown pin directions, cross-hierarchy traversal,
// ordered checkpoints, timing and live changes are outside the index.
const maxCells = 2048, maxPins = 16384, maxOccurrences = 100000;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const missing = () => fail("OBJECT_NOT_FOUND", "Indexed object, occurrence or cursor is unavailable");
const unsupported = () => fail("OBJECT_NOT_FOUND", "This query is unavailable in the scalar gate index");
const budget = () => fail("BUDGET_EXCEEDED", "Gate index query exceeds its local budget");
const check = signal => { if (signal?.aborted) fail("CANCELLED", "Gate index query cancelled"); };
const identity = canonicalId => {
  const escaped = !/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(canonicalId);
  return { canonicalId, escaped, displayName: escaped ? "\\" + canonicalId + " " : canonicalId };
};
const object = (node, kind, id) => ({ ...identity(id), kind, moduleName: node.name,
  occurrencePath: node.path, signalSpan: null });
const scope = p => ({ designId: p.designId, sourceRevision: 1,
  ...(p.rootModuleName !== undefined && { rootModuleName: p.rootModuleName }) });

function page(p, field, limit) {
  const offset = p.cursor === null ? 0 : /^(0|[1-9]\d{0,6})$/.test(p.cursor) ? Number(p.cursor) : missing();
  const items = [];
  let seen = 0;
  return {
    add(item) {
      if (seen++ < offset) return true;
      if (items.length >= limit) return false;
      items.push(item);
      return true;
    },
    finish(truncated = false) {
      if (seen < offset) missing();
      return { ...scope(p), [field]: items, truncated, nextCursor: truncated ? String(offset + items.length) : null };
    }
  };
}

function openIndex(db, entry, updatedAt) {
  db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;");
  const meta = db.prepare("SELECT sha256,top,expanded_cells FROM metadata").get();
  const moduleCount = db.prepare("SELECT count(*) AS n FROM modules").get().n;
  const moduleRow = db.prepare("SELECT name,leaf_count,child_count FROM modules WHERE name=?");
  function definition(name) {
    const model = moduleRow.get(name);
    if (model && [model.child_count, model.leaf_count].some(value => !Number.isSafeInteger(value) || value < 0))
      fail("corpus.index-mismatch", "Invalid module counts in gate index");
    return model;
  }
  const cell = db.prepare("SELECT name,type,child FROM cells WHERE module=? AND name=?");
  const children = db.prepare("SELECT name,type,child FROM cells INDEXED BY cell_child WHERE module=? AND child IS NOT NULL AND (child,name)>(?,?) ORDER BY child,name LIMIT 128");
  const endKey = db.prepare("SELECT name FROM cells WHERE module=? AND name>? ORDER BY name LIMIT 1 OFFSET 8191");
  const lastKey = db.prepare("SELECT name FROM cells WHERE module=? ORDER BY name DESC LIMIT 1");
  const matchingNames = db.prepare("SELECT name FROM cells WHERE module=? AND name>? AND name<=? AND instr(lower(name),?)>0 ORDER BY name");
  const leaves = db.prepare("SELECT name FROM cells WHERE module=? AND child IS NULL ORDER BY name LIMIT 64");
  const whole = db.prepare("SELECT name,type,child FROM cells WHERE module=? ORDER BY name LIMIT ?");
  const pins = db.prepare("SELECT pin,direction,net FROM pins WHERE module=? AND cell=? ORDER BY pin LIMIT ?");
  // DISTINCT can make SQLite choose the cell-first index, scanning millions
  // of pins per net. Seek by net and deduplicate only the bounded result.
  const neighbors = db.prepare("SELECT cell FROM pins INDEXED BY net_pin WHERE module=? AND net=? AND direction IN (?, 'inout') LIMIT ?");
  const { name: designId, topModule: top } = entry;
  const root = definition(top);
  if (!root || meta?.sha256 !== entry.sha256 || meta.top !== top || !Number.isSafeInteger(meta.expanded_cells) ||
      meta.expanded_cells < entry.expectedMinCells || Boolean(root.child_count) !== entry.hierarchical)
    fail("corpus.index-mismatch", "The gate index does not match the verified manifest entry");

  function resolve(name, path) {
    const ancestors = new Set([name]);
    for (const id of path) {
      name = cell.get(name, id)?.child || missing();
      if (ancestors.has(name)) missing();
      ancestors.add(name);
    }
    const model = definition(name) || missing();
    return { ...model, path, ancestors };
  }

  // A directory page must not materialize all siblings. Keyset iteration also
  // lets a recursive walk share one prepared statement across all levels.
  function* childRows(node) {
    let child = "", name = "", count = 0;
    while (count < node.child_count) {
      const batch = children.all(node.name, child, name);
      if (!batch.length || count + batch.length > node.child_count) missing();
      yield* batch;
      count += batch.length;
      ({ child, name } = batch.at(-1));
    }
  }

  // Walk instances lazily. Neither a full occurrence tree nor a flat leaf
  // catalogue is resident. The index rejects cyclic source hierarchies.
  function* walk(parent, depth, counter = { count: 0 }) {
    if (++counter.count > maxOccurrences) budget();
    yield parent;
    if (!depth || !parent.child_count) return;
    if (parent.path.length >= PROVIDER_LIMITS.maxOccurrenceDepth) budget();
    for (const { name, child } of childRows(parent)) {
      if (parent.ancestors.has(child)) missing();
      const model = definition(child) || missing();
      yield* walk({ ...model, path: [...parent.path, name], ancestors: new Set([...parent.ancestors, child]) }, depth - 1, counter);
    }
  }

  function hierarchy(p) {
    const origin = resolve(p.rootModuleName || top, p.parentOccurrencePath);
    const result = page(p, "nodes", Math.min(256, p.limit));
    for (const node of walk(origin, p.depth)) {
      if (node === origin) continue;
      if (!result.add({ ...identity(node.path.at(-1)), canonicalPath: node.path, moduleName: node.name,
        childCount: node.child_count, leafCount: node.leaf_count, isCycle: false, parameterBinding: [] })) return result.finish(true);
    }
    return result.finish();
  }

  async function search(p, signal) {
    const kinds = new Set(p.kinds || ["module", "cell"]);
    for (const kind of kinds) if (!["module", "cell"].includes(kind)) unsupported();
    const query = p.query.toLowerCase(), result = page(p, "items", p.limit), noMatches = new Set();
    const origin = resolve(p.rootModuleName || top, p.occurrencePath || []);
    let n = 0;
    for (const node of walk(origin, PROVIDER_LIMITS.maxOccurrenceDepth)) {
      if (++n % 128 === 0) { await yieldTurn(); check(signal); }
      if (kinds.has("module") && node.name.toLowerCase().includes(query) &&
          !result.add(object(node, "module", node.name))) return result.finish(true);
      if (!kinds.has("cell") || noMatches.has(node.name)) continue;
      // Seek to each bounded name-only chunk, allowing the HTTP cancel lane
      // to preempt even a negative substring search of the flat design.
      let after = "", found = false;
      while (true) {
        const end = endKey.get(node.name, after);
        const upper = end || lastKey.get(node.name);
        if (!upper) break;
        for (const { name } of matchingNames.iterate(node.name, after, upper.name, query)) {
          found = true;
          if (!result.add(object(node, "cell", name))) return result.finish(true);
        }
        if (!end) break;
        after = end.name;
        await yieldTurn();
        check(signal);
      }
      if (!found) noMatches.add(node.name);
    }
    return result.finish();
  }

  function loadGraph(node, p, rows) {
    const nets = new Map(), connections = [], cells = [];
    let incomplete = false;
    for (const { name, type, child, terminals } of rows) {
      cells.push({ ...identity(name), type, moduleName: child, isHinst: child !== null, parameterBinding: [],
        pins: terminals.map(({ pin, direction }) => ({ ...identity(pin), direction, range: null })) });
      for (const { pin, direction, net } of terminals) {
        if (net && !nets.has(net)) nets.set(net, { ...identity(net), range: null, signalSpan: null });
        if (!net || direction === "unknown") incomplete = true;
        connections.push({ cellId: name, pinId: pin,
          signal: net ? { ...identity(net), kind: "reference", signalSpan: null } : null });
      }
    }
    return { ...identity(node.name), ...scope(p), occurrencePath: node.path, parameterBinding: [],
      ports: [], nets: [...nets.values()], cells, connections, assigns: [],
      diagnostics: incomplete ? [{ severity: "warning", code: "corpus.scalar-boundary",
        message: "Some pin directions or scalar connections are unavailable in the gate index." }] : [] };
  }

  async function queryGraph(node, p, signal) {
    const selected = new Map();
    let pinCount = 0, unknownDirection;
    function include(row) {
      if (!row) missing();
      if (!selected.has(row.name)) {
        const terminals = pins.all(node.name, row.name, maxPins - pinCount + 1);
        pinCount += terminals.length;
        if (pinCount > maxPins || selected.size >= maxCells) budget();
        if (p.ends && !unknownDirection && terminals.some(pin => pin.direction === "unknown"))
          unknownDirection = object(node, "cell", row.name);
        selected.set(row.name, { ...row, terminals });
      }
    }
    if (!p.queryKind) {
      const count = node.child_count + (p.includeLeafCells ? node.leaf_count : 0);
      if (count > maxCells) budget();
      const rows = p.includeLeafCells ? whole.all(node.name, count + 1) : [...childRows(node)];
      if (rows.length !== count) missing();
      for (const row of rows) {
        if (selected.size % 64 === 0) { await yieldTurn(); check(signal); }
        include(row);
      }
      return loadGraph(node, p, selected.values());
    }
    if (p.crossHierarchy || p.through?.length) unsupported();
    if (p.maxNodes > maxCells) budget();
    function endpoint(ref) {
      if (ref.kind !== "cell" || ref.terminalId || ref.signalSpan) unsupported();
      if (ref.moduleName !== node.name || JSON.stringify(ref.occurrencePath) !== JSON.stringify(node.path)) missing();
      return cell.get(node.name, ref.canonicalId) || missing();
    }
    const rootRefs = p.roots || p.starts;
    for (const ref of rootRefs) include(endpoint(ref));
    if (!p.ends && selected.size > p.maxNodes) budget();
    const roots = [...selected.keys()];
    // Path length counts returned cells, not every sibling examined. Probe
    // destination pins before walking a bounded fanout, even on a clock net.
    const ends = new Set(), destination = new Map(), previous = new Map();
    for (const ref of p.ends || []) {
      const row = endpoint(ref);
      include(row);
      ends.add(row.name);
      for (const pin of selected.get(row.name).terminals)
        if (pin.net && ["input", "inout"].includes(pin.direction) && !destination.has(pin.net))
          destination.set(pin.net, row.name);
    }
    const visitLimit = p.ends ? Math.min(maxCells, selected.size + 8 * p.maxNodes) : p.maxNodes;
    let remainingPins = maxPins * 2;
    const maxDepth = Math.min(PROVIDER_LIMITS.maxHierarchyDepth, p.maxNodes - 1);
    let match = roots.find(id => ends.has(id)), truncated = false;
    const walks = p.ends ? [[maxDepth, "output", "input"]] :
      [[p.faninDepth, "input", "output"], [p.fanoutDepth, "output", "input"]];
    for (const [depth, direction, other] of walks) {
      const visited = new Set(roots), nets = new Set();
      let frontier = roots;
      for (let level = 0; level < depth && frontier.length && !truncated && !match; level++) {
        if (p.ends) {
          // Check every start in this layer before spending traversal budget
          // on unrelated branches of an earlier start or output pin.
          for (const id of frontier) {
            const direct = selected.get(id).terminals.find(pin =>
              ["output", "inout"].includes(pin.direction) && destination.has(pin.net));
            if (direct) {
              match = destination.get(direct.net);
              previous.set(match, id);
              break;
            }
          }
          if (match) break;
        }
        const next = [];
        expand: for (const id of frontier) {
          for (const pin of selected.get(id).terminals) {
            if (!pin.net || ![direction, "inout"].includes(pin.direction) || nets.has(pin.net)) continue;
            nets.add(pin.net);
            if (nets.size % 64 === 0) { await yieldTurn(); check(signal); }
            const pinLimit = Math.min(remainingPins, 8 * visitLimit);
            const adjacent = neighbors.all(node.name, pin.net, other, pinLimit + 1);
            remainingPins -= adjacent.length;
            for (const hit of adjacent) {
              if (visited.has(hit.cell)) continue;
              if (!selected.has(hit.cell) && selected.size === visitLimit) {
                truncated = true;
                break expand;
              }
              include(cell.get(node.name, hit.cell));
              visited.add(hit.cell);
              if (p.ends) previous.set(hit.cell, id);
              next.push(hit.cell);
            }
            if (adjacent.length > pinLimit) { truncated = true; break expand; }
          }
        }
        frontier = next;
      }
      if (p.ends && !match && frontier.length) truncated = true;
    }
    const path = [];
    for (let id = match; id; id = previous.get(id)) path.push(selected.get(id));
    const module = loadGraph(node, p, p.ends ? path.reverse() : selected.values());
    const boundaries = [];
    if (truncated) boundaries.push({ objectRef: rootRefs[0], reason: "budget" });
    if (!match && unknownDirection) boundaries.push({ objectRef: unknownDirection, reason: "unsupported" });
    return { ...scope(p), module, truncated, boundaries };
  }

  // Select a real internal leaf, never an occurrence inferred from an escaped
  // string. Only scalar cells with a local upstream and downstream peer qualify.
  function peer(node, name, terminals, dir, other) {
    for (const pin of terminals) if (pin.direction === dir && pin.net) {
      for (const hit of neighbors.all(node.name, pin.net, other, 8))
        if (hit.cell !== name && cell.get(node.name, hit.cell)?.child === null) return hit.cell;
    }
  }
  function sampleTarget(minimumDepth = entry.hierarchical ? 1 : 0) {
    const seen = new Set();
    for (const node of walk(resolve(top, []), PROVIDER_LIMITS.maxOccurrenceDepth)) {
      if (!node.leaf_count || seen.has(node.name) || node.path.length < minimumDepth) continue;
      seen.add(node.name);
      for (const { name } of leaves.all(node.name)) {
        if (name.length > 256) continue; // Must also be usable as a search query.
        const items = pins.all(node.name, name, 65);
        if (items.length > 64 || items.some(pin => !pin.net || pin.direction === "unknown")) continue;
        if (peer(node, name, items, "input", "output") && peer(node, name, items, "output", "input"))
          return object(node, "cell", name);
      }
    }
    missing();
  }
  function samplePath(target = sampleTarget()) {
    const node = resolve(top, target.occurrencePath);
    if (target.kind !== "cell" || target.moduleName !== node.name) missing();
    const name = target.canonicalId, terminals = pins.all(node.name, name, 64);
    const next = peer(node, name, terminals, "output", "input") || missing();
    return { starts: [object(node, "cell", name)], ends: [object(node, "cell", next)] };
  }

  async function dispatch(method, params, signal) {
    const p = normalizeProviderParams(method, params);
    check(signal);
    if (method === "provider.getCapabilities") return { protocol: PROVIDER_PROTOCOL, protocolVersion: PROVIDER_PROTOCOL_VERSION,
      providerName: "Indexed scalar gates", readOnly: true,
      capabilities: ["hierarchy", "moduleGraph", "lazyModuleGraph", "searchObjects", "traceCone", "tracePath", "cancel"],
      limits: { maxNodes: maxCells, maxDepth: PROVIDER_LIMITS.maxHierarchyDepth, maxResponseBytes: PROVIDER_LIMITS.maxResponseBytes } };
    if (method === "design.getInfo") return { designId, sourceRevision: 1, topModules: [top], updatedAt, moduleCount };
    if (p.designId !== designId) missing();
    if (p.revision !== undefined && p.revision !== 1) fail("STALE_REVISION", "Unknown gate index revision");
    if (method === "design.getHierarchy") return hierarchy(p);
    if (method === "design.searchObjects") return search(p, signal);
    if (method !== "design.getModuleGraph" && method !== "design.traceSubgraph") unsupported();
    return queryGraph(checkScope(p), p, signal);
  }
  function checkScope(p) {
    if (p.designId !== designId) missing();
    if (p.revision !== 1) fail("STALE_REVISION", "Unknown gate index revision");
    const node = resolve(p.rootModuleName || (p.occurrencePath.length ? top : p.moduleName), p.occurrencePath);
    if (node.name !== p.moduleName) missing();
    return node;
  }
  return { dispatch, checkScope, sampleTarget, samplePath, expandedCells: meta.expanded_cells,
    revision: () => 1, advanceRevision: unsupported, subscribe() {} };
}

export async function openLargeCorpusIndex({ log, indexPath, entry }) {
  let db;
  try {
    db = new DatabaseSync(indexPath, { readOnly: true, allowExtension: false, enableDoubleQuotedStringLiterals: false });
    const adapter = openIndex(db, entry, (await stat(indexPath)).mtime.toISOString());
    return { ...adapter, close() { if (db.isOpen) db.close(); } };
  } catch (error) {
    if (db?.isOpen) db.close();
    try { log?.error("corpus.index-failed", error, { operation: "corpus.index.open", code: error.code || "corpus.index-failed" }); }
    catch { /* The original setup error is authoritative. */ }
    throw error;
  }
}

export async function createLargeCorpusProvider({ token, log, indexPath, entry }) {
  const { createMockEdaProvider } = await import("./mock_eda_provider.mjs");
  const adapter = await openLargeCorpusIndex({ log, indexPath, entry });
  try {
    const provider = createMockEdaProvider({ token, log, adapter });
    return { ...provider, sampleTarget: adapter.sampleTarget, samplePath: adapter.samplePath, expandedCells: adapter.expandedCells, async close() {
      try { await provider.close(); } finally { adapter.close(); }
    } };
  } catch (error) {
    adapter.close();
    try { log?.error("corpus.provider-failed", error, { operation: "corpus.provider.open", code: error.code || "corpus.provider-failed" }); }
    catch { /* Preserve original failure. */ }
    throw error;
  }
}
