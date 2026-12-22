import { browserSuites, demand, fileIrHosts, fileIrScenarios, validateFileIr, validateFileIrRun, validateOnlineLarge } from "./release_policy.mjs";

const empty = value => Array.isArray(value) && value.length === 0;
const positive = value => Number.isSafeInteger(value) && value > 0;
const revisions = (values, start) => Array.isArray(values) && values.length === 7 - start &&
  values.every((value, i) => value === i + start);

// Each run has private output directories. Require the actual positive and
// negative observations, including failures recorded late in browser cleanup.
export function browserEvidence(id, records) {
  demand(records.length === browserSuites[id] && records.every(row => row && !row.failure &&
    (!Object.hasOwn(row, "status") || row.status === "PASS")), "Missing or failed browser records for " + id);
  if (id === "yosys_adapter") {
    const main = records.find(row => row.browser);
    const ui = main?.browser;
    const identity = records.find(row => row.escapedScalarGuiSelectedWires === 1);
    const passes = ["read_verilog", "hierarchy", "proc", "opt", "techmap", "abc"];
    demand(revisions(main?.revisions, 1) && passes.every((pass, i) => main.sourcePasses?.[i]?.sourcePass === pass &&
      main.sourcePasses[i].sourceRevision === i + 1), "Incomplete synthesis history");
    return {
      gui: ui.tclSelection === true && ui.liveProviderGui === true && ui.yosysSelectedCells === 1 &&
        ui.actualClickReplay?.duplicates === 0 && ui.snapshotCompare?.historicalSelectionRejected === "STALE_REVISION" &&
        ui.compareExitSingle?.side === null && main.busyVerified === true && main.cancelVerified === true,
      identity: identity?.blackboxPin?.blackbox === true && identity.busInterval?.clickedNet === "a[7:4]" &&
        identity.crossTap?.clickedNet === "hi[3:0]"
    };
  }
  if (id === "yosys_qa_scenario") {
    const small = records.find(row => row.revision === 3);
    const mapping = small?.optToAbc;
    const large = records.find(row => row.revision === 6);
    const ui = large?.browser;
    demand(large?.fullNode === true && ui?.searchFirst === true && ui.whole?.backend === "canvas" &&
      ui.whole.visibleNodeCount > 2000 && empty(ui.pageErrors) && ui.lod?.every(view => view.backend === "canvas" &&
        !view.painting && positive(view.visibleNodeCount)), "Incomplete large Canvas rendering");
    demand(ui.focused?.every(view => positive(view.nodes)) && ui.traces?.length &&
      ui.traces.every(trace => positive(trace.cells) && positive(trace.maxNodes) && trace.maxNodes <= 512 &&
        trace.cells + trace.ports <= trace.maxNodes), "Missing or over-budget focus trace");
    return { canvasNodes: large.wholeNodes, exportedNodes: ui.exported?.nodes, lod: ui.lod.map(view => view.detail),
      focusedModes: ui.focused.map(view => view.mode), reconvergence: positive(small?.reconvergence) && small.mappedRevision === 6,
      oneToMany: mapping?.fromRevision === 4 && mapping.toRevision === 6 &&
        mapping.oneToMany?.some(group => group.inputType === "$xor" && group.outputs > 1) };
  }
  if (id === "yosys_workflow_regressions") {
    const lanes = {};
    for (const row of records) {
      demand(row.stages?.every(stage => stage.status === "PASS") && empty(row.pageErrors) &&
        !Object.hasOwn(lanes, row.lane), "Failed or duplicated workflow " + row.lane);
      lanes[row.lane] = row.stages.map(stage => stage.stepId);
    }
    return { lanes };
  }
  const [row] = records;
  if (id === "yosys_qa_online_large") {
    validateOnlineLarge(row);
    const { start, synthesis, clicks, path, switches, refresh, metrics, pageErrors } = row;
    return { start, synthesis, clicks, path, switches, refresh, metrics, pageErrors };
  }
  if (id === "yosys_qa_history_pages") {
    const { oldRevisionPreserved, refreshClearedSelectionAndHistory: refresh, pageIsolation: pages,
      rectangleAnonymousName, rendererSelectionAndCenter } = row.checks ?? {};
    return { pages: empty(row.errors) && oldRevisionPreserved?.displayedRevision === 2 &&
      refresh?.removedObjectAbsent === true && refresh.altNoOp === true && pages?.p1Unchanged === true &&
      pages.p2UnchangedOnP1Click === true && rectangleAnonymousName?.status === "PASS" &&
      rendererSelectionAndCenter?.sourceRevision === 6 };
  }
  if (id === "yosys_qa_helpers_large") {
    demand(revisions(row.revisions, 2) && empty(row.pageErrors) && row.uiVerified === true &&
      row.lowWholeCountRejected === true && row.cleanupMs >= 0 && row.cleanupMs < 3000, "Incomplete Tcl QA helper run");
    return { verifiedNodes: row.wholeNodes };
  }
  if (id === "yosys_qa_read_selection") {
    return { recovered: row.status === "PASS" && row.sourceRevision === 1 && empty(row.pageErrors) &&
      row.ownerFailure?.code === "OBJECT_NOT_FOUND" && row.recoveredSelectedCells === 1 && row.cleanup?.stateRemains === false };
  }
  throw new Error("Unimplemented browser evidence check " + id);
}

function pageCount(ids) {
  demand(Array.isArray(ids) && ids.every(value => typeof value === "string" && value.length > 0) &&
    ids.length === new Set(ids).size, "Missing or duplicate file IR page identity");
  return ids.length;
}

function fileIrDetails(row) {
  const {scenario, ir} = row;
  const failure = "Missing or contradictory file IR observations";
  if (scenario === "standard") {
    demand(row.transport?.rawRequests === 0 && row.transport.irRequests >= ir.channels["input-ir"] &&
      positive(row.large?.numericRows), failure);
    return {pages:pageCount(row.pages), largeBytes:row.large.sizeBytes, sharedFrames:row.transport.sharedFrames};
  }
  const run = scenario === "netlist" ? row.netlist : scenario === "attachment" ? row.attachments : row.aig;
  demand(run && !run.pageError && !run.unreadable && run.raw === 0 && run.uploads === 0 && run.leaked === 0, failure);
  if (scenario === "netlist") {
    demand(row.phase === "netlist passed" && run.frames === ir.frames.netlist, failure);
    return {pages:pageCount(run.pages), restores:run.restores};
  }
  if (scenario === "attachment") {
    demand(row.phase === "attachments passed" && ["netlist", "timing", "cell-config"].every(key => run.startup?.[key] === 4) &&
      Object.keys(run.startup).length === 3 && Object.keys(run.commands || {}).length === 5 &&
      Object.entries(ir.completed).every(([key,count]) => count === (run.startup[key] || 0) + run.commands[key]), failure);
    return {opens:run.opens, closes:run.closes, diagnostics:run.diagnostics};
  }
  demand(scenario === "aig" && row.phase === "AIG passed" && Object.keys(run.frames || {}).length === 3 &&
    Object.entries(ir.completed).every(([key,count]) => count === run.frames[key]), failure);
  return {restores:run.restores, closes:run.closes, diagnostics:run.diagnostics};
}

// Project only checked counts into the portable report. Keep screenshots,
// session IDs and full local diagnostics on the Linux test machine.
function fileIrRun(row, commit) {
  demand(row?.commit === commit && row.failure === null && empty(row.pageErrors) && row.ir &&
    Array.isArray(row.checks) && row.checks.every(item => typeof item === "string" && item.length > 0) &&
    new Set(row.checks).size === row.checks.length, "Incomplete or stale server file IR run");
  return {adapter:row.adapter, scenario:row.scenario, checks:row.checks.length, ir:row.ir, details:fileIrDetails(row)};
}

export function fileIrEvidence(records, commit) {
  const runs = records.map(row => fileIrRun(row, commit));
  const result = {passed:runs.length, fileIr:{commit, executed:runs.length, failed:0, missing:0, runs}};
  validateFileIr(result);
  return result;
}

// A failed child may have finished several hosts. Keep validated counts for
// those, and identify missing versus rejected rows without exporting errors.
export function partialFileIrEvidence(lookup, commit) {
  const runs = [];
  let failed = 0, missing = 0;
  for (const adapter of fileIrHosts) {
    for (const scenario of fileIrScenarios) {
      try {
        const row = lookup(adapter, scenario);
        if (row === undefined) {
          missing++;
          runs.push({adapter, scenario, status:"missing"});
          continue;
        }
        const run = fileIrRun(row, commit);
        demand(run.adapter === adapter && run.scenario === scenario, "File IR scope mismatch");
        validateFileIrRun(run);
        runs.push(run);
      } catch {
        failed++;
        runs.push({adapter, scenario, status:"failed"});
      }
    }
  }
  return {commit, executed:runs.length - missing, failed, missing, runs};
}

export function selectionEvidence(reports) {
  demand(Array.isArray(reports) && reports.every(row => row.replay === "passed" && row.hover === "quiet" &&
    row.compareSide === "B" && row.canonicalRange === "a[7:4]" &&
    (row.adapter !== "node" || row.logDetailsAndJsonl === "passed")), "Incomplete selection replay or diagnostic export");
  return { passed: reports.length, hosts: reports.map(row => row.adapter) };
}
