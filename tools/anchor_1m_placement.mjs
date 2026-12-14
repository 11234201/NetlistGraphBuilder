// Synchronous, process-local hooks. Emit only completed steps and counts.
// Never retain a neighborhood or a directional candidate for reporting.
export function placementTimer(onStage, now = () => performance.now()) {
  let sampleMs = 0;
  return {
    start() { sampleMs = 0; return now(); },
    now() { return now() - sampleMs; },
    get sampleMs() { return sampleMs; },
    sample(row) {
      if (!onStage) return;
      const start = now();
      try { onStage("placeNodes", row); }
      finally { sampleMs += now() - start; }
    }
  };
}

export function instrumentPlacement(file, { before, after, replace }) {
  if (file === "bk_alignment.js") {
    before("export function buildNeighborhood(", 'import { isLongId as __long } from "./id_map.js";');
    before("let nodes = new Map(), ports = new Map(), incident =", `
      let __longNodes = 0, __longPorts = 0, __longest = 0;
      function __id(id, port) {
        if (typeof id === "string") {
          if (id.length > __longest) __longest = id.length;
          if (__long(id)) {
            if (port) __longPorts++;
            else __longNodes++;
          }
        }
        return id;
      }
      const __mark = (step, completed) => __details.placementTimer.sample({
        step, completed, longNodes: __longNodes, longPorts: __longPorts, longest: __longest });
      let __next = 65536;`);
    replace("indexEntry(nodes, node.id,", "indexEntry(nodes, __id(node.id, false),");
    replace("for (const port of node.ports) ports = addPortSlot(ports, port.id, port, !observe);", `
      for (const port of node.ports) ports = addPortSlot(ports, __id(port.id, true), port, !observe);
      if (nodes.size === __next) {
        __mark("indexed", nodes.size);
        __next *= 2;
      }`);
    before("let byId = new Map();", '__mark("endpoints", ports.size);');
    before("function nodeValues(values) {", '__mark("rows", rows.length);');
    before("for (const edge of graph.edges) {", "let __segments = 0;");
    before("incident.get(edge.sourceNodeId).push(edge);", "__segments++;");
    before("for (const [nodeId, entries] of incident)", '__mark("incident", __segments);');
    before("for (const side of ['left', 'right'])", '__mark("portOrder", incident.size);');
    before("const marked = new Set();", '__mark("neighbors", rows.length);');
    before("const blocks = new Map(), seen =", `
      __details.placementTimer.sample({ step: "matched", direction: horizontal + vertical, completed: rows.length });`);
    return;
  }
  if (file === "bk_compaction.js") {
    before("for (const block of roots) {", `
      const __mark = (step, completed) => __details.placementTimer.sample(
        { step, direction: horizontal + vertical, completed });
      __mark("roots", roots.length);`);
    before("const classIds =", '__mark("blocks", finished.size);');
    before("const absolute = (id)", '__mark("classShifts", classShifts.size);');
    before("let feasible = classFeasible;", '__mark("deferred", deferred.length);');
    return;
  }

  before("validateProperGraph(input);", `
    const __placement = { directions: [], triedBalance: false };
    const __clock = __details.placementTimer;
    let __started = __clock.start();
    const __step = key => {
      __placement[key] = __clock.now() - __started;
      __clock.sample({ step: key, ms: __placement[key] });
      __started = __clock.now();
    };`);
  after("validateProperGraph(input);", '__step("preValidateMs");');
  before("let selected = null;", `
    __placement.nodes = context.rows.length;
    __step("neighborhoodMs");`);
  replace("const candidate = compactBlocks(context, alignBlocks(context, horizontal, vertical));", `
    const __start = __clock.now(), __aligned = alignBlocks(context, horizontal, vertical);
    const __alignMs = __clock.now() - __start;
    __clock.sample({ step: "aligned", direction: horizontal + vertical,
      completed: __aligned.blocks.size, ms: __alignMs });
    const __compact = __clock.now(), candidate = compactBlocks(context, __aligned);
    __placement.directions.push({ direction: horizontal + vertical, feasible: candidate.feasible,
      size: candidate.size, alignMs: __alignMs, compactMs: __clock.now() - __compact });
    __clock.sample({ step: "direction", completed: __placement.directions.length,
      ...__placement.directions.at(-1) });`);
  before("if (!selected) throw", "__started = __clock.now();");
  before("if (!input.options.favorStraightEdges && input.nodes.length) {",
    "__placement.reference = selected.horizontal + selected.vertical;");
  after("if (!input.options.favorStraightEdges && input.nodes.length) {", "__placement.triedBalance = true;");
  before("const evidence = (candidate)", '__step("balanceMs");');
  before("validateP4(result);", '__step("writeMs");');
  after("validateP4(result);", '__step("postValidateMs");');
  replace("return freezeRecord(result);", `
    const __output = freezeRecord(result);
    __step("freezeMs");
    __placement.sampleMs = __clock.sampleMs;
    __details.placement(__placement, result.phaseData.selected);
    return __output;`);
}

const names = ["RIGHTDOWN", "RIGHTUP", "LEFTDOWN", "LEFTUP"];
const durations = ["preValidateMs", "neighborhoodMs", "balanceMs", "writeMs", "postValidateMs", "freezeMs", "sampleMs"];
const validTime = value => Number.isFinite(value) && value >= 0;

export function checkPlacement(row, selected) {
  if (!Number.isSafeInteger(row.nodes) || row.nodes < 0 || !durations.every(key => validTime(row[key])) ||
      row.directions?.length !== names.length || !names.every((name, i) => {
        const d = row.directions[i];
        return d?.direction === name && typeof d.feasible === "boolean" && typeof d.size === "number" &&
          (!d.feasible || Number.isFinite(d.size)) &&
          validTime(d.alignMs) && validTime(d.compactMs);
      })) {
    throw new Error("Incomplete BK placement measurement");
  }
  const feasible = row.directions.filter(d => d.feasible);
  const minimum = Math.min(...feasible.map(d => d.size));
  const first = feasible.find(d => d.size === minimum);
  if (!first || row.reference !== first.direction || typeof row.triedBalance !== "boolean" ||
      (selected === "BALANCEDBALANCED" ? !row.triedBalance : first.direction !== selected)) {
    throw new Error("Incomplete BK placement selection");
  }
  return Object.fromEntries(durations.map(key => [key, row[key]]));
}
