import { readonlyCollection } from "./readonly_collection.js";

const snapshots = new WeakSet();
// Keep bulk registrations out of the session snapshot table. Otherwise a
// tiny viewport or policy write after several imports can pay for resizing
// a table containing hundreds of thousands of worker records.
const workerRecords = new WeakSet();

// A frozen wrapper alone cannot vouch for mutable nested graph records.
export function isImmutableSnapshot(value) {
  return snapshots.has(value) || workerRecords.has(value);
}

// Only for exclusively owned structured-clone replies. Freeze records in
// place, replace collections with read-only views, and yield between batches.
// No partially protected value is published to the artifact store.
export async function adoptWorkerSnapshot(value, { signal, yieldControl = yieldToHost, allowFunctions = false,
  reuseDescendants = false } = {}) {
  const seen = new WeakMap();
  const pending = [];
  const reusable = reuseDescendants ? [] : null;
  function visit(item) {
    if (item === null || typeof item !== "object") {
      if (typeof item === "function") {
        if (!allowFunctions) throw new TypeError("Unexpected function in Worker reply");
        Object.freeze(item);
      }
      return item;
    }
    if (seen.has(item)) return seen.get(item);
    const map = item instanceof Map;
    const set = item instanceof Set;
    if (!map && !set && !Array.isArray(item) && ![null, Object.prototype].includes(Object.getPrototypeOf(item))) {
      throw new TypeError("Unsupported Worker snapshot value");
    }
    const target = map ? new Map() : set ? new Set() : item;
    const result = map || set ? readonlyCollection(target) : target;
    seen.set(item, result);
    reusable?.push(result);
    pending.push({ item, target, result, map, set });
    return result;
  }
  const root = visit(value);
  let deadline = performance.now() + 7;
  let work = 0;
  function check() {
    if (signal?.aborted) throw Object.assign(new Error("Snapshot cancelled"), { name: "AbortError" });
  }
  check();
  while (pending.length) {
    const { item, target, map, set } = pending.pop();
    for (const key of map || set ? item : Object.keys(item)) {
      if (map) {
        if (key[0] !== null && typeof key[0] === "object") throw new TypeError("Snapshot keys must be primitive");
        target.set(key[0], visit(key[1]));
      } else if (set) target.add(visit(key));
      else target[key] = visit(item[key]);
      if (++work % 512 === 0 && performance.now() >= deadline) {
        await yieldControl();
        check();
        deadline = performance.now() + 7;
      }
    }
    if (!map && !set) Object.freeze(target);
  }
  // Mark the roots reused by the artifact store only after all descendants
  // have been protected, including shared records and cycles.
  if (reusable) {
    // AIG projections reuse individual records, arrays and fanout tables.
    // A cancelled adoption must never bless a partially frozen cycle.
    for (const item of reusable) workerRecords.add(item);
  } else if (root && typeof root === "object") {
    snapshots.add(root);
    for (const item of Object.values(root)) if (item && typeof item === "object") snapshots.add(item);
  }
  return root;
}

function yieldToHost() {
  return globalThis.scheduler?.yield?.() || new Promise(resolve => setTimeout(resolve, 0));
}

// Snapshot supported session data, including collections whose native mutators
// are not disabled by Object.freeze. Never expose a collection's backing target.
export function immutableSnapshot(value, options = {}, seen = new WeakMap()) {
  let opts = options;
  let seenMap = seen;
  if (options instanceof WeakMap) {
    seenMap = options;
    opts = {};
  }
  const allowFunctions = Boolean(opts?.allowFunctions);
  if (typeof value === "function") {
    if (!allowFunctions) {
      throw new TypeError("Session snapshots do not support function values");
    }
    Object.freeze(value);
    return value;
  }
  if (value === null || typeof value !== "object") return value;
  if (isImmutableSnapshot(value)) return value;
  if (seenMap.has(value)) return seenMap.get(value);
  if (value instanceof Map || value instanceof Set) {
    const isMap = value instanceof Map;
    const target = isMap ? new Map() : new Set();
    const proxy = readonlyCollection(target);
    seenMap.set(value, proxy);
    if (isMap) for (const [key, item] of value) {
      if (key !== null && (typeof key === "object" || typeof key === "function")) {
        throw new TypeError("Session snapshot Map keys must be primitive values");
      }
      target.set(key, immutableSnapshot(item, opts, seenMap));
    }
    else for (const item of value) target.add(immutableSnapshot(item, opts, seenMap));
    snapshots.add(proxy);
    return proxy;
  }
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    throw new TypeError("Session snapshots require plain records, arrays, Maps or Sets");
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError("Session snapshots do not support Symbol properties");
  }
  const result = Array.isArray(value) ? new Array(value.length) : {};
  seenMap.set(value, result);
  for (const key of Object.keys(value)) {
    const item = immutableSnapshot(value[key], opts, seenMap);
    // Ordinary fresh data properties can use the fast assignment path. Keep
    // inherited names (especially __proto__ and accessors) as own data fields.
    if (key in result) Object.defineProperty(result, key, {
      value: item, enumerable: true, configurable: true, writable: true
    });
    else result[key] = item;
  }
  Object.freeze(result);
  snapshots.add(result);
  return result;
}
