// Dedicated process only. Time complete uninstrumented calls in a separate run.
import { createHash } from "node:crypto";
import { getHeapSpaceStatistics } from "node:v8";
import * as probe from "./anchor_layout_probe.mjs";
import { createDetails, instrumentDetails } from "./anchor_1m_details.mjs";
import { markMerge, sharedMerge } from "./anchor_1m_merge.mjs";
import { instrumentProjection } from "./anchor_1m_projection.mjs";

const hash = () => createHash("sha256");
const extra = new Set(["componentInputs", "componentView", "connectedComponents", "splitImplicitEndpoints", "materializeMeasuredGraph",
  "createMeasuredNativePorts", "validateP0", "validateP1"]);
const detailKeys = { assignLayers: "p2", buildProperGraph: "proper", mergeHyperedgeDummies: "merge", placeNodes: "p4",
  routeEdges: "p5", placeNetlistBusJoins: "join", buildWireRoutes: "wires" };

export function memorySample(timeline = false) {
  const started = timeline ? performance.now() : 0;
  const { heapUsed, rss, external, arrayBuffers } = process.memoryUsage();
  const sample = { heapUsed, rss, external, arrayBuffers, processPeakRssKiB: process.resourceUsage().maxRSS };
  if (timeline) {
    sample.spaces = Object.fromEntries(getHeapSpaceStatistics().map(space =>
      [space.space_name, { used: space.space_used_size, allocated: space.space_size }]));
    sample.readMs = performance.now() - started;
  }
  return sample;
}

export function installMillionProbe(emit, { timeline = false, projection = false } = {}) {
  // The worker owns argv[2]. Only read the dedicated diagnostic arguments.
  const { pivotAt, stopAfterPivots } = process.argv[3] === "--anchor-1m-pivots" ? JSON.parse(process.argv[4]) : {};
  const details = globalThis.__anchor1mDetails = createDetails(progress => {
    const pivot = progress.step === "pivot";
    const stop = pivot && stopAfterPivots !== undefined && progress.completed === stopAfterPivots;
    // Keep every checkpoint of a targeted replay, even on tiny components.
    const replay = pivotAt !== undefined || stopAfterPivots !== undefined;
    if (progress.nodes >= 10000 || (replay && (pivot || progress.step === "finished"))) {
      phase("sample", "assignLayers", { progress, elapsedMs: performance.now() - start });
    }
    if (stop) {
      const error = new Error("P2 diagnostic stopped after " + progress.completed + " pivots");
      error.code = "DIAGNOSTIC_STOP";
      throw error;
    }
  }, { pivotAt, stopAfterPivots, onStage(name, progress) {
    if (name !== current) return;
    // A small later component can still expand beyond the sampling threshold.
    if (progress.step === "expected" && large(progress)) sampleStage = true;
    if (!sampleStage) return;
    if (name === "orderAnchorLayers") progress = { ...progress, completed: stats.sweeps - sweepStart };
    phase("sample", name, { progress, elapsedMs: performance.now() - start });
  } });
  let stats, choices, ordinals, component, counts, current, previous, start, largest, sweepStart, sampleStage, merge;
  let compact, prefix, sequence;
  function reset() {
    stats = probe.reset();
    details.reset();
    ordinals = hash();
    component = -1;
    largest = {};
    current = previous = null;
    compact = false;
    if (timeline) {
      prefix = { events: 0, restored: 0, counts: {}, last: null };
      sequence = hash();
    }
    merge = null;
    counts = { scans: 0, selections: 0, updates: 0, comparisons: 0, repairs: 0, builds: 0, peak: 0, initialScan: 0 };
  }
  reset();

  function prefixSummary() {
    return { ...prefix, counts: { ...prefix.counts }, sha: sequence.copy().digest("hex") };
  }
  function phase(state, name, data) {
    // Keep the ordinary trace verbatim. In timeline mode, aggregate only
    // complete enter/leave streams for later small components. A large
    // expansion can still emit its own detailed samples midway through.
    if (compact && state !== "sample") {
      const key = name + "." + state;
      prefix.counts[key] = (prefix.counts[key] ?? 0) + 1;
      prefix.events++;
      prefix.last = { component, phase: name, state };
      sequence.update(JSON.stringify([component, name, state, data?.nodes, data?.edges, data?.digest]) + "\n");
      if (name !== "restoreLogicalEdges" || state !== "leave") return;
      const count = ++prefix.restored;
      if (count & (count - 1)) return;
      emit({ state: "sample", phase: "smallComponents", component, progress: prefixSummary(), memory: memorySample(true) });
      return;
    }
    emit({ state, phase: name, component, ...data, memory: memorySample(timeline) });
  }
  function large({ nodes, edges }) {
    return nodes >= 10000 || edges >= 10000;
  }
  globalThis.__anchor1mP1 = {
    enter(name) { phase("enter", name); this.time = performance.now(); },
    leave(name) { phase("leave", name, { ms: performance.now() - this.time }); },
    update() { counts.updates++; },
    before(size) {
      if (choices.count === 800) {
        phase("sample", "orientGraph", { first800: choices.hash.digest("hex"), pending: size, ...counts });
      }
    },
    compare() { counts.comparisons++; },
    repair() { counts.repairs++; },
    build(size, scanned) {
      counts.builds++;
      counts.initialScan += scanned;
      counts.peak = Math.max(counts.peak, size);
    },
    selected(id, flow) {
      if (++choices.count <= 800) choices.hash.update(JSON.stringify([id, flow]) + "\n");
      counts.selections++;
    }
  };

  if (projection) {
    globalThis.__anchor1mProjection = (step, counts) => {
      phase("sample", "projectNetlistBuses", { progress: { step, ...counts } });
    };
  }
  function instrument(url, raw) {
    const normalized = raw.replaceAll("\r\n", "\n");
    let source = instrumentDetails(url, projection ? instrumentProjection(url, normalized) : normalized, { timeline });
    if (url.endsWith("/p1_orientation.js")) {
      const insert = (anchor, statement) => {
        if (source.split(anchor).length !== 2) throw new Error("Missing P1 probe at " + anchor);
        source = source.replace(anchor, statement + anchor);
      };
      for (const [anchor, name] of [["const table = buildIncidence(ids, input.edges);", "buildIncidence"],
        ["validateP1(output);", "validateP1"]]) {
        if (source.split(anchor).length !== 2) throw new Error("Missing P1 probe for " + name);
        source = source.replace(anchor, `globalThis.__anchor1mP1.enter("${name}"); ${anchor} globalThis.__anchor1mP1.leave("${name}");`);
      }
      insert("outflow ??= new OutflowHeap", "globalThis.__anchor1mP1.before(remaining); ");
      insert("this.size = remaining;", "globalThis.__anchor1mP1.build(remaining, ids.length); ");
      insert("const left = this.flow[a]", "globalThis.__anchor1mP1.compare(); ");
      insert("this.flow[ordinal] = flow;", "globalThis.__anchor1mP1.repair(); ");
      insert("remove(chosen, 'maximum-outflow')", "globalThis.__anchor1mP1.selected(ids[chosen], outgoing[chosen] - incoming[chosen]); ");
      insert("classify(other);", "globalThis.__anchor1mP1.update(); ");
    }
    return source;
  }
  const hooks = probe.install({ phases: extra, instrument,
    enter(name, [input]) {
      current = name;
      if (name === "componentView" || (name === "withStructuralOrdering" && stats.components === 1)) component++;
      if (name === "packComponents") {
        compact = false;
        if (prefix?.events) phase("sample", "smallComponents", { progress: prefixSummary() });
        component = -1;
      }
      // Avoid extra writes for thousands of small disconnected components.
      sampleStage = component < 2 || large({ nodes: input?.nodes?.length, edges: input?.edges?.length });
      if (name === "componentView") compact = timeline && !sampleStage;
      if (name === "orientGraph") choices = { count: 0, hash: hash() };
      if (name === "orderAnchorLayers") sweepStart = stats.sweeps;
      if (name === "mergeHyperedgeDummies") merge = null;
      const shared = merge && ["preparePortGeometry", "prepareSelfLoops", "placeNodes"].includes(name)
        ? sharedMerge(merge, input) : undefined;
      if (name === "placeNodes") merge = null;
      phase("enter", name, { nodes: input?.nodes?.length, edges: input?.edges?.length, shared });
      start = performance.now();
    },
    leave(name, result, [input]) {
      const ms = performance.now() - start;
      const data = { ms, nodes: result?.nodes?.length, edges: result?.edges?.length };
      if (name === "connectedComponents") {
        stats.components = result.length;
        stats.largest = result[0]?.length ?? 0;
        Object.assign(data, { components: stats.components, largest: stats.largest });
      }
      if (name === "splitImplicitEndpoints") {
        for (const key of ["nodes", "edges"]) {
          let copied = 0;
          for (let i = 0; i < result[key].length; i++) if (result[key][i] !== input[key][i]) copied++;
          data[key + "Copied"] = copied;
        }
      }
      if (name === "createCanonicalGraph" || name === "componentView") data.digest = result.inputDigest;
      if (name === "withStructuralOrdering") {
        data.digest = result.orderingDigest;
        ordinals.update(result.orderingDigest);
      }
      if (name === "normalizeAnchorProfile") data.digest = result.digest;
      if (name === "orientGraph") data.p1 = { ...counts };
      if (name === "orderAnchorLayers") {
        data.sweeps = stats.sweeps - sweepStart;
        data.crossings = result.phaseData.crossings;
      }
      if (name === "mergeHyperedgeDummies") {
        data.merged = result.phaseData.mergedDummyCount;
        merge = markMerge(result);
      }
      if (detailKeys[name]) data.details = details.latest(detailKeys[name]);
      if (component === 0 && !stats.calls.packComponents) largest[name] = ms;
      phase("leave", name, data);
      previous = name;
      current = null;
    }
  });
  return { hooks, reset, snapshot(components) {
    if (components !== undefined) {
      probe.assertLoaded(components, { allowNoBoundaries: stats.expandedEdges === 0 });
      details.assertComplete(components);
      if ((components > 1 && stats.calls.componentView !== components)
          || stats.components !== components || stats.calls.withStructuralOrdering !== components
          || !stats.calls.splitImplicitEndpoints || !stats.calls.createCanonicalGraph
          || !stats.calls.materializeMeasuredGraph || !stats.calls.createMeasuredNativePorts) {
        throw new Error("Incomplete million-cell measurement");
      }
    }
    const { orderingDigests, ...summary } = stats;
    return { ...summary, orderingHash: ordinals.copy().digest("hex"), largestMs: largest,
      ...(prefix?.events ? { smallComponents: prefixSummary() } : {}),
      p1: counts, current, previous, details: details.snapshot() };
  } };
}
