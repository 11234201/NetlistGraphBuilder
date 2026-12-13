import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createMockEdaProvider, flattenMockHierarchy, traceMockSubgraph } from "./mock_eda_provider.mjs";
import { readProviderToken } from "./provider_proxy.mjs";
import { createTerminalLog } from "./terminal_log.mjs";
import { PROVIDER_PROTOCOL, normalizeProviderParams, PROVIDER_LIMITS } from "../src/contracts/data_provider.js";

const designId = "soc-1m", laneLength = 200, escapeName = "u_pipe[0]/reg#1";
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const missing = () => fail("OBJECT_NOT_FOUND", "Unknown design object or occurrence");
const identity = canonicalId => ({ canonicalId, escaped: canonicalId === escapeName,
  displayName: canonicalId === escapeName ? "\\" + canonicalId + " " : canonicalId });
const span = (signalId, left, right) => ({ signalId, left, right });
const ref = (id, signalSpan = null) => ({ ...identity(id), kind: "reference", signalSpan });
const named = (id, direction, bus = false) => ({ ...identity(id), direction, range: bus ? { msb: 63, lsb: 0 } : null });
const net = id => ({ ...identity(id), range: null, signalSpan: null });
const gateName = (node, i) => node.name === "unit0" && i === node.count - 1 ? escapeName : "g" + i;
const rootFields = p => p.rootModuleName === undefined ? {} : { rootModuleName: p.rootModuleName };
const scope = p => ({ designId, sourceRevision: p.revision, ...rootFields(p) });
const binding = index => [{ ...identity("INDEX"), value: index }];
const startsWith = (path, prefix) => prefix.every((item, index) => path[index] === item);

// Only the definition catalogue is resident. The 10K top-level workload and
// 220 SRAMs are additional to the 512 x 2,000 standard gates in the units.
const definitions = new Map();
function define(name, parent, index, count = 0, macro = false) {
  const instance = "u_" + name;
  const node = { name, instance, index, count, macro, children: [], path: parent ? [...parent.path, instance] : [] };
  parent?.children.push(node);
  definitions.set(name, node);
  return node;
}
const top = define("top", null, 0, 10000);
for (let i = 0; i < 4; i++) {
  const cluster = define("cluster" + i, top, i);
  for (let j = 0; j < 4; j++) {
    const tile = define("tile" + (4 * i + j), cluster, 4 * i + j);
    for (let k = 0; k < 32; k++) {
      const index = 32 * tile.index + k;
      define("unit" + index, tile, index, 2000, index < 220);
    }
  }
}
function resolve(root, path) {
  let node = definitions.get(root);
  for (const id of path) node = node?.children.find(next => next.instance === id);
  return node || missing();
}
function hierarchy(p) {
  const queue = [{ node: resolve(p.rootModuleName || top.name, p.parentOccurrencePath), path: p.parentOccurrencePath, level: 0 }];
  const rows = [];
  for (const { node, path, level } of queue) for (const child of node.children) {
    const canonicalPath = [...path, child.instance];
    rows.push({ ...identity(child.instance), canonicalPath, moduleName: child.name, childCount: child.children.length,
      leafCount: child.count + Number(child.macro), isCycle: false, parameterBinding: binding(child.index) });
    if (level + 1 < p.depth) queue.push({ node: child, path: canonicalPath, level: level + 1 });
  }
  const offset = parseCursor(p.cursor, rows.length), nodes = rows.slice(offset, offset + p.limit), next = offset + nodes.length;
  return { ...scope(p), nodes, truncated: next < rows.length, nextCursor: next < rows.length ? String(next) : null };
}
function parseCursor(cursor, maximum) {
  if (cursor === null) return 0;
  if (!/^(0|[1-9]\d{0,8})$/.test(cursor) || Number(cursor) > maximum) missing();
  return Number(cursor);
}
function object(node, path, kind, id) {
  return { ...identity(id), kind, moduleName: node.name, occurrencePath: path, signalSpan: null };
}
function search(p) {
  const root = resolve(p.rootModuleName || top.name, []), query = p.query.toLowerCase(), items = [];
  const allowed = kind => !p.kinds || p.kinds.includes(kind);
  const names = new Map();
  // Repeated lanes have identical names. Match each distinct dictionary once,
  // then page over the occurrences without allocating one record per gate.
  function matches(node) {
    const key = node.name === "unit0" ? node.name : node.count;
    if (!names.has(key)) {
      const found = [];
      for (let i = 0; i < node.count; i++) {
        const name = gateName(node, i);
        if (allowed("cell") && name.toLowerCase().includes(query)) found.push(["cell", name]);
        if (allowed("net") && i % laneLength !== laneLength - 1 && ("n" + i).includes(query)) found.push(["net", "n" + i]);
      }
      names.set(key, found);
    }
    return names.get(key);
  }
  const offset = parseCursor(p.cursor, 3000000);
  let seen = 0;
  for (const node of definitions.values()) {
    if (!startsWith(node.path, root.path)) continue;
    const path = node.path.slice(root.path.length);
    if (!startsWith(path, p.occurrencePath || [])) continue;
    const basic = [["module", node.name], ["port", "A"], ["port", "Y"], ...node.children.map(child => ["cell", child.instance])];
    if (node.macro) basic.push(["cell", "sram"]);
    for (const rows of [basic.filter(([kind, name]) => allowed(kind) && name.toLowerCase().includes(query)), matches(node)]) {
      const start = Math.max(0, offset - seen);
      for (let i = start; i < rows.length; i++) {
        if (items.length === p.limit) return { ...scope(p), items, truncated: true, nextCursor: String(offset + items.length) };
        const [kind, name] = rows[i];
        items.push({ ...object(node, path, kind, name), ...(kind === "module" && { childCount: node.children.length }) });
      }
      seen += rows.length;
    }
  }
  if (seen < offset) missing();
  return { ...scope(p), items, truncated: false, nextCursor: null };
}

function graph(node, p, lanes, branch) {
  const cells = [], connections = [], nets = [], ports = [named("A", "input", true), named("Y", "output", true)]
    .map(pin => ({ ...pin, signalSpan: span(pin.canonicalId, 63, 0) }));
  nets.push(...ports.map(({ direction, ...declaration }) => declaration));
  function cell(name, type, input, output, child, blackbox = false) {
    cells.push({ ...identity(name), type, moduleName: child?.name ?? null, isHinst: Boolean(child),
      parameterBinding: child ? binding(child.index) : [], ...(blackbox && { blackbox }),
      pins: [named("A", "input", Boolean(child)), named("Y", "output", Boolean(child))] });
    connections.push({ cellId: name, pinId: "A", signal: input }, { cellId: name, pinId: "Y", signal: output });
  }
  for (const [i, child] of node.children.entries()) {
    if (branch && !branch.has(child.name)) continue;
    const input = { kind: "concat", items: [ref("A", span("A", 63, 32)), ref("A", span("A", 31, 0))] };
    cell(child.instance, child.name, input, i === 0 ? ref("Y") : null, child);
  }
  if (p.includeLeafCells) {
    if (node.macro) cell("sram", "SRAM_64x1024", ref("A", span("A", 63, 63)), null, null, true);
    for (let lane = 0; lane < node.count / laneLength; lane++) {
      if (lanes && !lanes.has(lane)) continue;
      for (let k = 0; k < laneLength; k++) {
        const i = lane * laneLength + k, last = k === laneLength - 1;
        if (!last) nets.push(net("n" + i));
        const first = node === top ? null : ref("A", span("A", lane, lane));
        const final = node === top ? null : ref("Y", span("Y", lane, lane));
        cell(gateName(node, i), i === 0 && p.revision % 2 === 0 ? "INV" : "BUF",
          k === 0 ? first : ref("n" + (i - 1)), last ? final : ref("n" + i));
      }
    }
  }
  return { ...identity(node.name), ...scope(p), occurrencePath: p.occurrencePath, parameterBinding: binding(node.index),
    ports, nets, cells, connections, assigns: [], diagnostics: [] };
}

function trace(node, p) {
  const refs = p.roots || [...p.starts, ...p.ends, ...p.through || []];
  const modules = new Map([[node.name, new Set()]]), branch = new Set();
  for (const endpoint of refs) {
    if (!startsWith(endpoint.occurrencePath, p.occurrencePath)) missing();
    const relative = endpoint.occurrencePath.slice(p.occurrencePath.length);
    if (!p.crossHierarchy && relative.length) missing();
    let owner = node;
    for (const id of relative) {
      owner = owner.children.find(n => n.instance === id) || missing();
      branch.add(owner.name);
      if (!modules.has(owner.name)) modules.set(owner.name, new Set());
    }
    if (endpoint.moduleName !== owner.name) missing();
    const lanes = modules.get(owner.name);
    const match = /^[gn](\d+)$/.exec(endpoint.canonicalId);
    if (match) lanes.add(Math.floor(Number(match[1]) / laneLength));
    else if (endpoint.canonicalId === escapeName) lanes.add(9);
    else if (endpoint.kind === "port" && owner !== top) for (let i = 0; i < owner.count / laneLength; i++) lanes.add(i);
  }
  const models = new Map();
  for (const [name, lanes] of modules) {
    const current = definitions.get(name);
    models.set(name, graph(current, { ...p, includeLeafCells: true }, lanes, branch.size ? branch : null));
  }
  const root = models.get(node.name);
  const expanded = branch.size ? flattenMockHierarchy(root, models) : { module: root };
  return traceMockSubgraph(expanded.module, p, expanded.aliases, module => retainSignalDeclarations(module, refs));
}

function retainSignalDeclarations(module, refs) {
  // The trace uses complete lanes to prove connectivity. Do not send all
  // their unused declarations to the browser for a tiny local projection.
  const needed = new Set(module.ports.map(port => port.canonicalId));
  for (const endpoint of refs) if (endpoint.kind === "net") needed.add(endpoint.canonicalId);
  function collect(signal) {
    if (signal?.kind === "concat") signal.items.forEach(collect);
    else if (signal?.kind === "reference") needed.add(signal.canonicalId);
  }
  for (const row of module.connections) collect(row.signal);
  return { ...module, nets: module.nets.filter(row => needed.has(row.canonicalId)) };
}

export function createMock1mProvider({ token, traceDelayMs = 0, passHoldMs = 2000, log } = {}) {
  for (const ms of [traceDelayMs, passHoldMs])
    if (!Number.isSafeInteger(ms) || ms < 0 || ms > 60000) fail("BUDGET_EXCEEDED", "Invalid mock delay");
  let revision = 1, busy = false, publish;
  const controller = new AbortController();
  function advanceRevision() {
    publish({ designId, type: "revision.changed", newRevision: ++revision, changeSummary: "Updated first gate" });
    return revision;
  }
  async function runPass(operation = "opt") {
    if (busy) fail("PROVIDER_BUSY", "A pass is already in progress");
    publish({ designId, type: "provider.state", state: "busy", operation, retryAfterMs: passHoldMs });
    busy = true;
    try {
      await delay(passHoldMs, undefined, { signal: controller.signal });
      return advanceRevision();
    } finally {
      busy = false;
      if (!controller.signal.aborted) publish({ designId, type: "provider.state", state: "idle" });
    }
  }
  async function dispatch(method, params, signal) {
    const p = normalizeProviderParams(method, params);
    if (method === "provider.getCapabilities") return { protocol: PROVIDER_PROTOCOL, protocolVersion: "1.0", readOnly: true,
      providerName: "Procedural 1M", capabilities: ["hierarchy", "moduleGraph", "traceCone", "tracePath", "traceOrderedPath",
        "timing", "revisionEvents", "cancel", "lazyModuleGraph", "searchObjects", "providerStateEvents"],
      limits: { maxNodes: PROVIDER_LIMITS.maxTraceNodes, maxDepth: 64, maxResponseBytes: PROVIDER_LIMITS.maxResponseBytes } };
    if (busy) fail("PROVIDER_BUSY", "Optimization is in progress");
    if (method === "design.getInfo") return { designId, sourceRevision: revision, topModules: [top.name],
      updatedAt: new Date(Date.UTC(2026, 11, 12, 0, 0, revision)).toISOString(), moduleCount: definitions.size };
    if (p.designId !== designId) missing();
    if (method === "events.subscribe") return { subscribed: true, designId, sourceRevision: revision };
    if (p.revision > revision) fail("STALE_REVISION", "Unknown snapshot");
    if (method === "design.getHierarchy") return hierarchy(p);
    if (method === "design.searchObjects") return search(p);
    const node = resolve(p.rootModuleName || (p.occurrencePath.length ? top.name : p.moduleName), p.occurrencePath);
    if (node.name !== p.moduleName) missing();
    if (method === "design.getModuleGraph") return graph(node, p);
    if (method === "design.traceSubgraph") {
      if (traceDelayMs) try { await delay(traceDelayMs, undefined, { signal }); }
      catch (error) { if (signal?.aborted) fail("CANCELLED", "Trace cancelled"); throw error; }
      return trace(node, p);
    }
    if (method === "timing.getOverlay") return { ...scope(p), moduleName: node.name, occurrencePath: p.occurrencePath,
      staRunId: "sta-" + p.revision, corner: p.corner, mode: p.mode, unit: "ns", paths: [],
      records: node.count ? [{ objectRef: { ...object(node, p.occurrencePath, "pin", "g0"), terminalId: "Y" },
        slack: p.revision % 2 ? -0.12 : 0.04 }] : [] };
    missing();
  }
  const provider = createMockEdaProvider({ token, log, adapter: { dispatch, advanceRevision, revision: () => revision,
    subscribe(listener) { publish = listener; } } });
  return { ...provider, runPass, close() { controller.abort(); return provider.close(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const log = createTerminalLog("mock-1m-provider");
  try {
    const provider = createMock1mProvider({ token: readProviderToken({}), log });
    const address = await provider.listen();
    console.log(JSON.stringify({ event: "ready", host: address.address, port: address.port,
      url: "http://127.0.0.1:" + address.port, protocol: PROVIDER_PROTOCOL }));
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void provider.close());
  } catch (error) {
    log.error("provider.mock.start-failed", error, { operation: "provider.mock.start", code: error.code || "provider.mock.failed" });
    process.exitCode = 1;
  }
}
