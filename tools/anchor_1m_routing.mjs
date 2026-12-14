import { newArcAccess } from "./anchor_1m_arcs.mjs";

const routeTimes = [
  "validateMs", "endpointIndexMs", "groupEdgesMs", "adjacencyMs", "anchorsMs", "segmentsMs", "thresholdMs",
  "edgeIndexMs", "alignmentMs", "placeMs", "dependenciesMs", "splitMs", "slotsMs", "bendsMs", "advanceMs",
  "nodeWriteMs", "edgeWriteMs", "freezeMs"
];
const restoreTimes = ["segmentIndexMs", "logicalIndexMs", "portIndexMs", "chainsMs", "selfMs", "translateMs", "freezeMs"];

// One synchronous invocation. Completed phase counters are published only
// after freezeRecord succeeds. Time spent in progress callbacks is separate.
export function routingMeter(restoring, now = () => performance.now(), onStage) {
  const keys = restoring ? restoreTimes : routeTimes;
  const values = restoring ? {} : {
    ...newArcAccess(), initialVisits: 0, initialHits: 0, splitArcVisits: 0, splitAdjacentVisits: 0,
    aliases: 0, links: 0, junctionTests: 0, serialized: 0, junctions: 0, junctionMs: 0,
    removedArcs: 0, dropped: 0, reversed: 0, connections: 0, sampleMs: 0
  };
  let start = now(), prepared = 0, groupedEdges = 0, segments = 0;
  return {
    values,
    step(key) {
      const t = now();
      values[key] = (values[key] ?? 0) + (t - start);
      start = t;
    },
    milestone(key) {
      this.step(key);
      if (onStage) this.sampled(() => onStage("routeEdges", { step: key, ms: values[key] }));
    },
    // P4 validation alone can exceed the remaining process budget. Report
    // a prefix of the current timer without splitting or restarting it.
    prefix(step) {
      if (!onStage) return;
      const partialMs = now() - start;
      this.sampled(() => onStage("routeEdges", { step, partialMs }));
    },
    // All boundaries are constructed before the first one is routed. These
    // counts describe construction only, never completed routing work.
    prepared(total, edgeCount, segmentCount) {
      this.step("thresholdMs");
      groupedEdges += edgeCount;
      segments += segmentCount;
      prepared++;
      if (onStage && (prepared === total || !(prepared & (prepared - 1)))) {
        this.sampled(() => {
          const { adjacencyMs, anchorsMs, segmentsMs, thresholdMs } = values;
          onStage("routeEdges", { step: "prepared", prepared, total, groupedEdges, segments,
            adjacencyMs, anchorsMs, segmentsMs, thresholdMs });
        });
      }
    },
    sampled(fn) {
      const before = now();
      try { return fn(); }
      finally {
        const elapsed = now() - before;
        values.sampleMs += elapsed;
        start += elapsed;
      }
    },
    finish() {
      if (keys.some(key => !Number.isFinite(values[key])) || Object.entries(values).some(([key, n]) =>
        !Number.isFinite(n) || n < 0 || (!key.endsWith("Ms") && !Number.isSafeInteger(n)))) {
        throw new Error("Incomplete routing cost measurement");
      }
      return values;
    }
  };
}

function instrumentBoundaries({ before, after }) {
  // createRoutingBoundaries is also called outside the measured P5 phase.
  before("const ports=indexRoutingPorts(", '__details.routeWork?.prefix("endpointNodes");');
  before("const boundaries=Array.from(", '__details.routeWork?.milestone("endpointIndexMs");');
  before("for(const boundary of boundaries)", '__details.routeWork?.milestone("groupEdgesMs");');
  before("if(physicalAnchors)boundary.physicalAnchorAliases=", '__details.routeWork?.step("adjacencyMs");');
  before("const assigned=", `
    if (__details.routeWork) {
      __details.routeWork.step("anchorsMs");
      __details.routeWork.values.aliases += boundary.physicalAnchorAliases?.groupCount ?? 0;
      __details.routeWork.values.links += boundary.physicalAnchorAliases?.linkCount ?? 0;
    }`);
  before("let minimum=Number.MAX_VALUE;", '__details.routeWork?.step("segmentsMs");');
  after("boundary.criticalThreshold=profile.criticalThresholdFactor*minimum;",
    "__details.routeWork?.prepared(boundaries.length, boundary.edges.length, segments.length);");
}

function instrumentRoute({ before, after, replace }) {
  before("validateP4(input);", `
    const __work = __details.routeWork = __details.meter(false), __cost = __work.values;
    try {`);
  after("validateP4(input);", '__work.milestone("validateMs");');
  before("const {layerWidths,offsets}=", `
    const __routing = { nodes: nodes.size, sample: [] };
    __work.milestone("edgeIndexMs");`);
  after("measureLayerAlignment(input);", '__work.milestone("alignmentMs");');
  before("const dependencyResult=buildDependencies(", `
    __work.step("placeMs");
    const __access = __details.arcAccess = __details.newArcAccess();`);
  before("capture('dependencies',", `
    __work.step("dependenciesMs");
    __cost.initialVisits += __access.intervalVisits;
    __cost.initialHits += __access.intervalHits;
    const __boundary = __details.boundary(left, dependencyResult);`);
  replace("options.edgeEdgeSpacing,{signal});", "options.edgeEdgeSpacing,{signal, __boundary});");
  before("capture('after-critical',", `
    __work.step("splitMs");
    __cost.splitArcVisits += __access.arcVisits;
    __cost.splitAdjacentVisits += __access.adjacentVisits;`);
  before("const segmentById=", `
    __work.step("slotsMs");
    __details.arcAccess = null;
    __details.checkArcAccess(__access, __boundary, !observe, split.splits.length);
    __details.addCounts(__cost, __access);`);
  after("const addJunction=(route,segment,point)=> {", "__cost.junctionTests++;");
  before("const key=JSON.stringify(point);", "__cost.serialized++; const __start = performance.now();");
  replace("junctions.add(key);}", "junctions.add(key); __cost.junctions++;} __cost.junctionMs += performance.now() - __start;");
  before("capture('routed',", `
    __work.step("bendsMs");
    __work.sampled(() => __details.routed(__routing, __boundary, split, slotCount));`);
  after("x+=width;", '__work.step("advanceMs");');
  before("const absolute=(portId)=>", '__work.step("nodeWriteMs");');
  replace("return freezeRecord({...input,phase:'p5'", `
    __work.step("edgeWriteMs");
    const __output = freezeRecord({...input,phase:'p5'`);
  after("phaseData:{events}});", `
    __work.step("freezeMs");
    __details.routing(__routing, __work.finish());
    return __output;
    } finally { __details.routeWork = null; __details.arcAccess = null; }`);
}

function instrumentRestore({ before, after, replace }) {
  before("const segments=new Map(", "const __work = __details.meter(true);");
  before("const logical=new Map(", '__work.step("segmentIndexMs");');
  before("const ports=", '__work.step("logicalIndexMs");');
  before("const absolute=(id)=>", '__work.step("portIndexMs");');
  before("let nodes=input.nodes.filter", '__work.step("chainsMs");');
  before("edges.sort(", '__work.step("selfMs");');
  replace("return freezeRecord({...base,", '__work.step("translateMs"); const __output = freezeRecord({...base,');
  after("restoredEdgeCount:edges.length}});", `
    __work.step("freezeMs");
    __details.restored(__work.finish());
    return __output;`);
}

export function instrumentRouting(file, hooks) {
  switch (file) {
    case "validate_p4.js":
      // Only the recheck from routeEdges runs with a live P5 meter.
      hooks.after("validateProperGraph(graph);", '__details.routeWork?.prefix("validateProper");');
      hooks.before("for (const node of graph.nodes)", '__details.routeWork?.prefix("validateIndex");');
      hooks.before("for (const layer of graph.layers)", '__details.routeWork?.prefix("validateCoordinates");');
      break;
    case "p5_routing.js": instrumentRoute(hooks); break;
    case "routing_segments.js": instrumentBoundaries(hooks); break;
    case "restore_edges.js": instrumentRestore(hooks); break;
    case "routing_split.js":
      hooks.after("allEdges.delete(edge);", "if (__details.routeWork) __details.routeWork.values.removedArcs++;");
      break;
    case "routing_cycles.js":
      hooks.before("const feedback=[],oriented=[];", "const __cost = __details.routeWork?.values;");
      hooks.replace("if(weight<=0)return;", "if(weight<=0){if (__cost) __cost.dropped++; return;}");
      hooks.before("connectRanks?.(target.rank,source.rank);", "if (__cost) { __cost.reversed++; __cost.connections++; }");
      hooks.before("connectRanks?.(source.rank,target.rank);", "if (__cost) __cost.connections++;");
      break;
  }
}
