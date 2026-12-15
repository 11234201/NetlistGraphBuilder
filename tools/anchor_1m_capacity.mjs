// Linux, one independent process per table. Example:
// node tools/anchor_1m_capacity.mjs --kind map --entries 27631548
// For the expanded node index, compare proper-node and paged-node at
// 16777217 entries. Repeat with proper-segment and paged-segment.
// A successful run only proves a lower bound for this version and key type.
import { writeSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { sanitizeLogDetails } from "../src/foundation/log_details.js";
import { IdMap } from "../src/layout/anchor_layered/id_map.js";
import { ProperIndex, addNodeSlot, addSegmentSlot } from "../src/layout/anchor_layered/proper_index.js";
import { supervise } from "./anchor_1m_supervisor.mjs";

const operation = "benchmark.anchor-1m.capacity";
const properKinds = ["proper-node", "proper-segment", "paged-node", "paged-segment"];
const pagedWriters = { "paged-node": addNodeSlot, "paged-segment": addSegmentSlot };
const kinds = ["map", "set", "id-map", "weak-map", "u32", ...properKinds];

function checkDemand(kind, entries) {
  if (!kinds.includes(kind)) throw new TypeError("Expected --kind " + kinds.join("|"));
  // The ordinal adjacency tables store the final offset in a Uint32.
  if (!Number.isSafeInteger(entries) || entries < 1 || entries > 0xffffffff) {
    throw new RangeError("Invalid --entries for a Uint32 offset");
  }
}

function createTable(kind, entries) {
  if (properKinds.includes(kind)) return new ProperIndex(undefined, pagedWriters[kind]);
  // Numeric keys isolate native collection growth. IdMap also exercises real
  // short string keys. Keep WeakMap keys alive through the verification pass.
  switch (kind) {
    case "map": return new Map();
    case "set": return new Set();
    case "id-map": return new IdMap();
    case "weak-map": return new WeakMap();
    case "u32": return new Uint32Array(entries + 1);
  }
}

// Sample both sides of the production page width and the previously
// observed native table limit. Neither value is a predicted outcome.
export function capacityCheckpoints(kind, entries) {
  checkDemand(kind, entries);
  const counts = new Set([entries]);
  for (let n = 1; n < entries; n *= 2) counts.add(n);
  if (properKinds.includes(kind)) {
    for (const n of [2 ** 23, 2 ** 24]) {
      if (n - 1 < entries) counts.add(n - 1);
      if (n + 1 < entries) counts.add(n + 1);
    }
  }
  return [...counts].sort((a, b) => a - b);
}

// Use the ID shapes from proper_graph.js with synthetic edge names in
// canonical order. Generate them lazily so the fixture owns no second table.
export function properKey(kind, ordinal) {
  const edge = "e" + String(ordinal).padStart(10, "0");
  return kind.endsWith("-node") ? 'dummy:["' + edge + '",1,"span"]' : 'segment:["' + edge + '",0]';
}

function verifyProper(index, kind, completed, final) {
  const last = properKey(kind, completed - 1);
  if (index.slots.size !== completed || !index.has(last) || index.slots.get(last) !== completed - 1 ||
      !index.has(properKey(kind, 0))) throw new Error("Incorrect proper index prefix");
  // Publishing a prefix would force detachment on the next append and
  // measure a different workload. Publish only after the final insertion.
  if (!final) return;
  const slots = index.finish();
  const replay = new ProperIndex(slots, pagedWriters[kind]);
  let position = 0;
  for (const [id, ordinal] of slots) {
    const expected = properKey(kind, position);
    if (id !== expected || ordinal !== position || slots.get(expected) !== position || replay.has(expected)) {
      throw new Error("Incorrect proper index entry at slot " + position);
    }
    replay.append(expected);
    position++;
  }
  if (position !== completed || replay.finish() !== slots) throw new Error("Incomplete proper index replay");
}

// The injected factory lets the unit suite exercise the exact failure boundary
// on a handful of keys, without exhausting a real collection.
export function fillCapacity(kind, entries, checkpoint, create = createTable) {
  const checkpoints = capacityCheckpoints(kind, entries);
  const proper = properKinds.includes(kind);
  let completed = 0, stage = "allocate";
  try {
    const table = create(kind, entries);
    const keys = kind === "weak-map" ? new Array(entries) : null;
    for (const end of checkpoints) {
      stage = "insert";
      for (; completed < end; completed++) {
        const i = completed;
        if (proper) {
          const id = properKey(kind, i);
          if (table.has(id)) throw new Error("Unexpected duplicate proper ID at slot " + i);
          table.append(id);
        } else if (kind === "set") table.add(i);
        else if (kind === "u32") table[i + 1] = i + 1;
        else if (keys) {
          keys[i] = {};
          table.set(keys[i], i);
        } else table.set(kind === "id-map" ? "p" + i : i, i);
      }
      stage = "verify";
      if (proper) verifyProper(table, kind, completed, end === entries);
      else if (kind === "u32") {
        if (table.length !== entries + 1 || table[0] !== 0 || table[end] !== end) {
          throw new Error("Incorrect Uint32 offset or sentinel");
        }
      } else if (!keys && table.size !== end) throw new Error("Incorrect collection size");
      // Check every inserted key once, including all retained WeakMap keys.
      if (!proper && end === entries) {
        for (let i = 0; i < entries; i++) {
          if (kind === "u32") {
            if (table[i + 1] !== i + 1) throw new Error("Incorrect Uint32 offset at slot " + (i + 1));
            continue;
          }
          const key = keys ? keys[i] : kind === "id-map" ? "p" + i : i;
          if (kind === "set" ? !table.has(key) : table.get(key) !== i) {
            throw new Error("Collection lookup failed at slot " + i);
          }
        }
      }
      stage = "checkpoint";
      checkpoint(completed, "checkpoint");
    }
    return { ok: true, completed, ...(proper && { verifiedOrdinals: completed, reusedPrefix: true }) };
  } catch (error) {
    const limit = kind === "set" ? "Set" : kind === "weak-map" ? "WeakMap" : "Map";
    const capacity = stage === "insert" && kind !== "u32" && error instanceof RangeError &&
      error.message === limit + " maximum size exceeded";
    const code = capacity ? "collection-limit" : stage + "-failed";
    const details = sanitizeLogDetails({ operation, code, stage, kind, entries, jobId: process.pid, error });
    // Keep the high-water mark between powers of two. A failing diagnostic
    // sink must neither overwrite the exception nor call itself a second time.
    if (stage !== "checkpoint") {
      try { checkpoint(completed, "failed"); }
      catch { details.finalSampleMissing = true; }
    }
    // firstFailed is a one-based insertion attempt, never an inferred limit
    // from a timeout, allocation failure during table creation or bad readback.
    return { ok: false, code, completed, firstFailed: stage === "insert" ? completed + 1 : null, details };
  }
}

export function capacityWorker(kind, entries) {
  function send(event, fields = {}) {
    const bytes = Buffer.from(JSON.stringify({ event, name: kind, ...fields }) + "\n");
    for (let offset = 0; offset < bytes.length;) offset += writeSync(1, bytes, offset);
  }
  send("ready", { pid: process.pid });
  send("start");
  function sample(completed, state) {
    send("phase", { phase: "capacity", state, completed,
      memory: { ...process.memoryUsage(), processPeakRssKiB: process.resourceUsage().maxRSS } });
  }
  send("result", fillCapacity(kind, entries, sample));
  send("done");
}

// Preserve the supervisor's original signal, bounded stderr and failure code.
// A V8 allocation error alone cannot identify the exhausted system resource.
export function capacityFailureCode({ failure, stderr }) {
  if (failure !== "signal" && failure !== "exit") return failure;
  if (/FATAL ERROR:[^\r\n]*JavaScript heap out of memory/i.test(stderr)) return "heap-allocation-failed";
  if (/std::bad_alloc/.test(stderr)) return "native-allocation-failed";
  return failure;
}

export async function probeCapacity({ kind, entries, heapMiB = 4096, rssMiB = 6144, timeoutMs = 180000, signal }) {
  const checkpoints = capacityCheckpoints(kind, entries);
  for (const [name, value] of Object.entries({ heapMiB, rssMiB, timeoutMs })) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 0x7fffffff) throw new RangeError("Invalid --" + name);
  }
  const samples = [];
  let pid, result, lastCheckpoint = 0;
  const script = "const { capacityWorker } = await import(process.argv[1]); capacityWorker(process.argv[2], Number(process.argv[3]))";
  const outcome = await supervise({ command: process.execPath,
    args: ["--max-old-space-size=" + heapMiB, "--input-type=module", "--eval", script, import.meta.url, kind, String(entries)],
    timeoutMs, rssMiB, signal, onEvent(row, elapsedMs) {
      if (row.event === "ready") pid = row.pid;
      if (row.event === "phase") {
        const next = checkpoints[samples.length];
        if (row.phase !== "capacity" || !pid || lastCheckpoint === entries ||
            (row.state === "checkpoint" ? row.completed !== next :
              row.state !== "failed" || !Number.isInteger(row.completed) ||
              row.completed < lastCheckpoint || row.completed > next)) {
          throw new Error("Invalid capacity checkpoint");
        }
        lastCheckpoint = row.completed;
        samples.push({ elapsedMs, state: row.state, completed: row.completed, ...row.memory });
      }
      if (row.event === "result") result = row;
    } });
  const context = { kind, entries, heapMiB, rssMiB, timeoutMs, node: process.version, v8: process.versions.v8,
    pid, samples, process: outcome };
  // A late kill (including the worker HWM check) overrides even a valid row.
  if (outcome.failure) {
    return { ...context, ok: false, code: capacityFailureCode(outcome), completed: samples.at(-1)?.completed ?? 0,
      firstFailed: null };
  }
  if (!pid || !result || result.name !== kind || (result.ok
    ? result.completed !== entries || lastCheckpoint !== entries || samples.at(-1)?.state !== "checkpoint"
    : !result.details || result.details.jobId !== pid)) throw new Error("Incomplete capacity evidence");
  if (result.ok && properKinds.includes(kind) &&
      (result.verifiedOrdinals !== entries || result.reusedPrefix !== true)) throw new Error("Incomplete proper index evidence");
  return { ...context, ok: result.ok, code: result.code ?? null, completed: result.completed,
    firstFailed: result.firstFailed ?? null, details: result.details,
    ...(result.ok && properKinds.includes(kind) && { verifiedOrdinals: result.verifiedOrdinals, reusedPrefix: true }) };
}

async function main() {
  const options = { kind: { type: "string" }, entries: { type: "string" },
    heapMiB: { type: "string" }, rssMiB: { type: "string" }, timeoutMs: { type: "string" } };
  const { values } = parseArgs({ options });
  for (const key of Object.keys(values)) if (key !== "kind") {
    if (!/^[1-9]\d*$/.test(values[key])) throw new RangeError("Invalid --" + key);
    values[key] = Number(values[key]);
  }
  const report = await probeCapacity(values);
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.exitCode = 1;
    console.error(JSON.stringify(sanitizeLogDetails({ operation, code: "run-failed", jobId: process.pid, error })));
  });
}
