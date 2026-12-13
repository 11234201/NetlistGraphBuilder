// Offline, synchronous probes in a dedicated CLI process only. Do not enable
// onPhase: it changes which snapshots are retained in P3 through P5.
import { registerHooks } from "node:module";

const phases = new Set([
  "measureNetlistGraph", "normalizeAnchorProfile", "createCanonicalGraph", "withStructuralOrdering",
  "orientGraph", "assignLayers", "buildProperGraph", "orderAnchorLayers", "mergeHyperedgeDummies",
  "preparePortGeometry", "prepareSelfLoops", "placeNodes", "routeEdges", "restoreLogicalEdges",
  "packComponents", "validateRoutes", "placeWireLabels", "buildWireRoutes", "finalizeLayoutGraph",
  "placeNetlistBusJoins"
]);
const details = new Set(["buildDependencies", "splitCriticalCycles", "assignBoundarySlots",
  "createRoutingBoundaries", "validateProperGraph", "validateMergeInput", "jsonDigest"]);
const sourceRoot = new URL("../src/", import.meta.url).href;
const loaded = new Set();
const stack = [];
let sample;
let observer;

export function reset() {
  sample = { phasesMs: {}, nestedMs: {}, calls: {}, digestBytes: {}, orderingDigests: [],
    expandedNodes: 0, expandedEdges: 0, mergedNodes: 0, layers: 0, pivots: 0, limited: 0,
    sweeps: 0, pairs: 0, arcs: 0, peakArcs: 0, splits: 0 };
  return sample;
}

export function assertLoaded(components, { allowNoBoundaries = false } = {}) {
  for (const name of [...phases, ...details, "sweep"]) {
    if (!loaded.has(name)) throw new Error("Missing layout probe: " + name);
  }
  const { calls, orderingDigests } = sample;
  for (const name of ["orientGraph", "assignLayers", "buildProperGraph", "orderAnchorLayers",
    "mergeHyperedgeDummies", "validateMergeInput", "placeNodes", "routeEdges", "restoreLogicalEdges"]) {
    if (calls[name] !== components) throw new Error("Missing component probe: " + name);
  }
  if (!components || calls.placeNetlistBusJoins !== 1 || !calls.validateProperGraph
      || (!allowNoBoundaries && !calls.buildDependencies) || calls.buildDependencies !== calls.splitCriticalCycles
      || calls.buildDependencies !== calls.assignBoundarySlots || orderingDigests.length !== components
      || !orderingDigests.every(value => /^sha256:[0-9a-f]{64}$/.test(value))
      || ![sample.pivots, sample.pairs, sample.arcs, sample.expandedNodes,
        sample.expandedEdges, sample.mergedNodes].every(Number.isSafeInteger)) {
    throw new Error("Incomplete measured layout");
  }
}

function add(target, key, value) {
  target[key] = (target[key] ?? 0) + value;
}

function record(name, result, args, duration) {
  const parent = stack.at(-1);
  // Only outer calls contribute to the main phase table. A split can
  // rebuild selected dependencies, which are not part of the initial graph.
  if (stack.length && (!details.has(name) || stack[0] === "placeNetlistBusJoins")) return;
  if (name === "buildDependencies" && parent !== "routeEdges") return;
  // The merge precheck still performs a full proper-graph validation.
  if (name === "validateMergeInput") {
    add(sample.calls, name, 1);
    name = "validateProperGraph";
  }
  add(sample.calls, name, 1);
  add(stack.length ? sample.nestedMs : sample.phasesMs, name, duration);
  if (name === "orderAnchorLayers") sample.orderingDigests.push(args[0].orderingDigest);
  if (name === "buildProperGraph") {
    sample.expandedNodes += result.nodes.length;
    sample.expandedEdges += result.edges.length;
    sample.layers = Math.max(sample.layers, result.layers.length);
  }
  if (name === "mergeHyperedgeDummies") sample.mergedNodes += result.nodes.length;
  if (name === "assignLayers") for (const component of result.phaseData.components) {
    sample.pivots += component.pivotCount;
    if (component.termination === "iteration-limit") sample.limited++;
  }
  if (name === "buildDependencies") {
    sample.pairs += result.candidatePairCount;
    sample.arcs += result.dependencies.length;
    sample.peakArcs = Math.max(sample.peakArcs, result.dependencies.length);
  }
  if (name === "splitCriticalCycles") sample.splits += result.splits.length;
}

export function measure(name, fn, args) {
  const outer = !stack.length;
  if (outer) observer?.enter(name, args, sample);
  stack.push(name);
  const started = performance.now();
  let result;
  try { result = fn(...args); }
  finally { stack.pop(); }
  record(name, result, args, performance.now() - started);
  if (outer) observer?.leave(name, result, args, sample);
  return result;
}

export function digestBytes(bytes) {
  add(sample.digestBytes, stack.at(-2), bytes);
}

export function sweep() { sample.sweeps++; }

export function install(extension) {
  observer = extension;
  return registerHooks({ load(url, context, next) {
    const module = next(url, context);
    if (!url.startsWith(sourceRoot) || !url.endsWith(".js")) return module;
    let changed = false;
    function found(name) {
      if (loaded.has(name)) throw new Error("Ambiguous layout probe: " + name);
      loaded.add(name);
      changed = true;
    }
    const raw = String(module.source);
    const instrumented = extension?.instrument(url, raw) ?? raw;
    changed = instrumented !== raw;
    let source = instrumented.replace(/^export function (\w+)\(/gm, (match, name) => {
      if (!phases.has(name) && !details.has(name) && !extension?.phases.has(name)) return match;
      found(name);
      return `export function ${name}(...args) {return __probe.measure("${name}", __${name}, args)}
function __${name}(`;
    });
    if (url.endsWith("/json_digest.js")) {
      const finish = "return stream.digest();";
      if (source.split(finish).length !== 2) throw new Error("Missing streamed digest probe");
      source = source.replace(finish, "__probe.digestBytes(stream.bytes); " + finish);
    }
    if (url.endsWith("/p3_ordering.js")) {
      source = source.replaceAll("const score = scoreLayers(current);", match => {
        found("sweep");
        return "__probe.sweep(); " + match;
      });
    }
    return changed ? { ...module, source: `import * as __probe from ${JSON.stringify(import.meta.url)};\n${source}` } : module;
  } });
}
