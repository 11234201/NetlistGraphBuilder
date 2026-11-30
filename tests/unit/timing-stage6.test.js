// Historical source identifiers/input were redacted on 2026-12-01; this archival revision is not a validated release.
import { createTestViewBridges } from "../helpers/view_session_bridges.js";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { createInputController } from "../../src/app/input_controller.js";
import { detectQuickInputKind } from "../../src/app/quickInput.js";
import { sampleTiming } from "../../src/app/sampleTiming.js";
import { createDocumentStore } from "../../src/application/document_store.js";
import { createImportRequests } from "../../src/application/import_requests.js";
import { mergeNetlistSources } from "../../src/domains/netlist/design_merge.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { renderSchematicSvg } from "../../src/domains/netlist/netlist_scene.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { layoutGraph } from "../../src/layout/simpleLayered.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import {
  annotateGraphTiming,
  normalizeTimingDisplayPolicy
} from "../../src/timing/timingAnnotation.js";
import { parseTimingLog, mergeTimingDatasets } from "../../src/timing/timingParser.js";
import { annotateTimingBadges } from "../../src/timing/timing_badges.js";
import { renderNetTimingPanel, renderTimingPanel } from "../../src/ui/timingPanel.js";

test("tabular timing parser supports simple 4-column, missing values, and slack auto-inference", () => {
  const source = `
# Pre-map & Post-map timing sample
@module alu_core
@stage pre_map
@unit ns

point       at      rt      slack
in_a[0]     0.120   0.100   -0.020
out_sum[0]  0.850   0.800   -
clk         0.000   -       -
`;
  const timing = parseTimingLog(source);
  assert.equal(timing.format, "tabular");
  assert.equal(timing.module, "alu_core");
  assert.equal(timing.stage, "pre_map");
  assert.equal(timing.unit, "ns");
  assert.equal(timing.recordCount, 3);
  assert.equal(timing.records[0].point, "in_a[0]");
  assert.equal(timing.records[0].slack, -0.02);
  assert.equal(timing.records[0].slackDerived, false);
  assert.equal(timing.records[1].point, "out_sum[0]");
  assert.equal(timing.records[1].slack, -0.05);
  assert.equal(timing.records[1].slackDerived, true);
  assert.equal(timing.records[2].rt, null);
  assert.equal(timing.records[2].slack, null);
  assert.equal(detectQuickInputKind(source), "timing");
});

test("detailed tabular timing supports delay, slew, edge, and kind columns", () => {
  const source = `
@module alu_core
@stage post_layout
@unit ns
point        at     rt     slack   delay  slew   edge  kind
in_a[0]      0.120  0.100  -0.020  0.000  0.015  r     port
u_buf/A      0.125  0.105  -0.020  0.005  0.022  r     pin
u_buf/Z      0.165  0.145  -0.020  0.040  0.018  r     pin
`;
  const timing = parseTimingLog(source);
  assert.equal(timing.stage, "post_layout");
  assert.equal(timing.recordCount, 3);
  assert.equal(timing.records[1].delay, 0.005);
  assert.equal(timing.records[1].slew, 0.022);
  assert.equal(timing.records[1].edge, "r");
  assert.equal(timing.records[1].kind, "pin");
});

test("JSON timing parser supports compact arrays, detailed objects, and multi-module dictionaries", () => {
  const jsonText = JSON.stringify({
    version: "1.0",
    stage: "post_layout",
    unit: "ns",
    modules: {
      mod_before: {
        points: {
          "in_a": [0.1, 0.2, 0.1],
          "u0/Z": { at: 0.35, rt: 0.3, delay: 0.08, slew: 0.02, edge: "f", kind: "pin" }
        }
      },
      mod_after: {
        points: {
          "u0/Z": [0.28, 0.3, 0.02]
        }
      }
    }
  });
  const timing = parseTimingLog(jsonText);
  assert.equal(timing.format, "json");
  assert.equal(timing.stage, "post_layout");
  assert.equal(timing.recordCount, 3);
  assert.equal(timing.scopes.mod_before.length, 2);
  assert.equal(timing.scopes.mod_before[1].slack, -0.05);
  assert.equal(timing.scopes.mod_before[1].slackDerived, true);
  assert.equal(timing.scopes.mod_before[1].delay, 0.08);
  assert.equal(timing.scopes.mod_after.length, 1);
  assert.equal(detectQuickInputKind(jsonText), "timing");
});

test("disambiguates escaped port names containing '/' from cell instance pins", () => {
  const verilog = `
module \\top_mod (\\u_dp_add_0/w_gen_1207 , out_y);
  input \\u_dp_add_0/w_gen_1207 ;
  output out_y;
  BUF \\u_dp_add_0/u_buf_0 (.A(\\u_dp_add_0/w_gen_1207 ), .Z(out_y));
endmodule`;
  const [mod] = parseVerilog(verilog).modules;
  const timing = parseTimingLog(`
@module \\top_mod
point                        at     rt     slack
\\u_dp_add_0/w_gen_1207      0.100  0.080  -0.020
\\u_dp_add_0/u_buf_0/A       0.110  0.090  -0.020
\\u_dp_add_0/u_buf_0/Z       0.180  0.160  -0.020
`);
  const graph = buildWorkspaceGraph(mod, { timing });
  const inputPort = graph.nodes.find((node) => node.kind === "input");
  const cellNode = graph.nodes.find((node) => node.kind === "cell");

  assert.ok(inputPort.timing, "escaped input port with '/' should receive port timing");
  assert.equal(inputPort.timing.slack, -0.02);
  assert.ok(inputPort.timing.badges.length > 0, "port should have visible timing badges");
  assert.ok(cellNode.timing, "escaped cell should receive pin timing");
  assert.equal(cellNode.timing.pins.A.at, 0.11);
  assert.equal(cellNode.timing.pins.Z.at, 0.18);

  // Clicking the annotated Port must render timingPanel without throwing
  const portPanelHtml = renderTimingPanel(inputPort, inputPort.timing.badges);
  assert.match(portPanelHtml, /-0\.02/);
});

test("Net point timing attaches to its Source driver and survives assign alias normalization", () => {
  const verilog = `
module net_source_demo (input a, output y);
  wire n_drv;
  wire n_alias;
  BUF u_drv (.A(a), .Z(n_drv));
  assign n_alias = n_drv;
  INV u_load (.I(n_alias), .ZN(y));
endmodule`;
  const [mod] = parseVerilog(verilog).modules;
  const timing = parseTimingLog(`
@module net_source_demo
point     at     rt     slack  slew
n_alias   0.420  0.390  -0.030 0.044
`);
  const graph = buildWorkspaceGraph(mod, { timing, showAliases: false });
  const drvCell = graph.nodes.find((node) => node.label === "u_drv");
  const loadCell = graph.nodes.find((node) => node.label === "u_load");

  assert.ok(drvCell.timing, "driver cell u_drv should receive net source timing even after assign collapse");
  assert.equal(drvCell.timing.pins.Z.at, 0.42);
  assert.equal(drvCell.timing.pins.Z.slack, -0.03);
  assert.equal(drvCell.timing.pins.Z.sourceKind, "net");
  assert.equal(loadCell.timing, undefined, "load cell should not falsely receive net source timing");
  assert.ok(graph.netTiming.n_alias);
  assert.ok(graph.netTiming.n_drv);
  assert.equal(graph.netTiming.n_drv.slack, -0.03);

  const netPanelHtml = renderNetTimingPanel(graph.netTiming.n_drv);
  assert.match(netPanelHtml, /-0\.03/);
  assert.match(netPanelHtml, /0\.044/);
});

test("tabular timing parser strips inline comments and trailing notes", () => {
  const source = `
@module top # inline directive comment
point        at     rt     slack // C++ style inline
in_a[0]      0.120  0.100  -0.020 # critical setup
in_a[1]      0.150  0.200  0.050 // normal
`;
  const timing = parseTimingLog(source);
  assert.equal(timing.module, "top");
  assert.equal(timing.recordCount, 2);
  assert.equal(timing.records[0].slack, -0.02);
  assert.equal(timing.records[1].slack, 0.05);
});

test("port timing renders visible badges and tooltip in SVG and normalizes display policy", () => {
  const timing = parseTimingLog(`
@module top
point        at        rt         slack      slew
w_gen_14670  0.311245  -0.017425  -0.328670  0.044
`);
  const annotated = annotateGraphTiming({
    moduleName: "top",
    nodes: [{
      id: "input:w",
      kind: "input",
      label: "w_gen_14670",
      ref: { name: "w_gen_14670" },
      x: 0,
      y: 0,
      width: 80,
      height: 30
    }],
    edges: [],
    bounds: { x: 0, y: 0, width: 100, height: 50 }
  }, timing);
  const svg = renderSchematicSvg(annotated);
  assert.match(svg, /slew 0\.044/);
  assert.match(svg, /timing-badge timing-badge-port/);
  assert.doesNotMatch(svg, />w_gen_14670 [^<]*slew/);

  // When policy is none (empty), all timing badges are suppressed
  const hiddenAnnotated = annotateGraphTiming({
    moduleName: "top",
    nodes: [{
      id: "input:w",
      kind: "input",
      label: "w_gen_14670",
      ref: { name: "w_gen_14670" },
      x: 0,
      y: 0,
      width: 80,
      height: 30
    }],
    edges: [],
    bounds: { x: 0, y: 0, width: 100, height: 50 }
  }, timing, { displayPolicy: { metrics: [] } });
  const hiddenSvg = renderSchematicSvg(hiddenAnnotated);
  assert.doesNotMatch(hiddenSvg, /timing-badge/);

  assert.deepEqual(normalizeTimingDisplayPolicy({ metrics: ["rt", "slew", "rt", "bad"] }), {
    metrics: ["rt", "slew"],
    threshold: 0
  });
  assert.deepEqual(normalizeTimingDisplayPolicy({ metrics: [] }), {
    metrics: [],
    threshold: 0
  });
  assert.deepEqual(normalizeTimingDisplayPolicy({ metrics: ["none"] }), {
    metrics: [],
    threshold: 0
  });
});

test("default startup opens built-in sample module with timing initialized and verified", async () => {
  const state = createAppState(DEFAULT_LAYOUT_POLICY);
  const elements = {
    searchInput: {},
    layoutProviderSelect: {},
    coneDepthInput: {},
    faninDepthInput: {},
    fanoutDepthInput: {}
  };
  let renderedGraph = null;
  let readyMessageReported = null;
  const noOp = () => {};
  const services = new Proxy({
    ...createTestViewBridges(state),
    importRequests: createImportRequests(),
    documents: createDocumentStore(),
    viewSessions: { closeByDocument: noOp },
    workspaceJobs: { cancelDocument: noOp },
    netlistFeature: { buildSearchIndex: () => [] },
    cloneObjectRefs: (refs) => [...(refs || [])],
    selectModule(name) {
      state.currentModule = state.design.modules.find((mod) => mod.name === name);
    },
    renderCurrentModuleGraph(options = {}) {
      readyMessageReported = options.readyMessage;
      renderedGraph = layoutGraph(buildWorkspaceGraph(state.currentModule, { timing: state.timing, builtinCellRecognition: false }));
      options.onRendered?.(renderedGraph);
    }
  }, { get: (target, key) => key in target ? target[key] : noOp });

  const controller = createInputController({ state, elements, services });
  await controller.initializeApplication(null);

  // 1. Verifies default startup selects the baseline module
  assert.equal(state.currentModule?.name, "archived_module_5e16e0302e");
  assert.ok(state.timing, "timing should be loaded by default for built-in sample");
  assert.equal(state.timing.format, "tabular");
  assert.equal(state.timing.stage, "post_map");
  assert.equal(state.timing.unit, "ns");
  assert.ok(state.timing.recordCount >= 60, "timing report should contain full point records");

  // 2. Both modules have timing scopes
  assert.ok(state.timing.scopes["archived_module_5e16e0302e"]);
  assert.ok(state.timing.scopes["archived_module_29abd3a8c1"]);

  // 3. Status message reports timing instance count
  assert.match(readyMessageReported, /timing: \d+ instance\(s\)/);

  // 4. Default rendered graph for baseline module has critical path annotations
  assert.ok(renderedGraph, "graph should be rendered");
  const criticalNodes = renderedGraph.nodes.filter((node) => node.timing?.worstSlack < 0 || node.timing?.slack < 0);
  assert.ok(criticalNodes.length > 0, "baseline module should have critical timing violations");
  const svg = renderSchematicSvg(renderedGraph);
  assert.match(svg, /timing-badge/);
  assert.match(svg, /timing-critical/);

  // 5. Flex module (resynthesized) meets timing (slack > 0)
  const flexModule = state.design.modules.find((mod) => mod.name === "archived_module_29abd3a8c1");
  const flexGraph = layoutGraph(buildWorkspaceGraph(flexModule, { timing: state.timing, builtinCellRecognition: false }));
  const flexCritical = flexGraph.nodes.filter((node) => node.timing?.worstSlack < 0 || node.timing?.slack < 0);
  assert.equal(flexCritical.length, 0, "flex module should have 0 timing violations");
  const flexSvg = renderSchematicSvg(flexGraph);
  assert.match(flexSvg, /timing-badge/);
  assert.doesNotMatch(flexSvg, /timing-critical/);

  // 6. Worst slack threshold test:
  // When threshold = 0.02, flex module (slack ~ +0.015 < 0.02) gets marked as timing-critical
  const flexGraphThreshold = layoutGraph(buildWorkspaceGraph(flexModule, {
    builtinCellRecognition: false,
    timing: state.timing,
    timingDisplayPolicy: { metrics: ["slack"], threshold: 0.02 }
  }));
  const flexSvgThreshold = renderSchematicSvg(flexGraphThreshold);
  assert.match(flexSvgThreshold, /timing-critical/);

  // When threshold = -0.05, baseline module (slack ~ -0.040 >= -0.05) is NOT marked as timing-critical
  const baselineModule = state.design.modules.find((mod) => mod.name === "archived_module_5e16e0302e");
  const baselineGraphRelaxed = layoutGraph(buildWorkspaceGraph(baselineModule, {
    builtinCellRecognition: false,
    timing: state.timing,
    timingDisplayPolicy: { metrics: ["slack"], threshold: -0.05 }
  }));
  const baselineSvgRelaxed = renderSchematicSvg(baselineGraphRelaxed);
  assert.doesNotMatch(baselineSvgRelaxed, /timing-critical/);
});

// Historical test containing a retired design input removed during the 2026-12-01 source audit.


// Historical test containing a retired design input removed during the 2026-12-01 source audit.


// Historical test containing a retired design input removed during the 2026-12-01 source audit.


// Historical test containing a retired design input removed during the 2026-12-01 source audit.


// Historical test containing a retired design input removed during the 2026-12-01 source audit.


// Historical test containing a retired design input removed during the 2026-12-01 source audit.


// Historical test containing a retired design input removed during the 2026-12-01 source audit.


// Historical test containing a retired design input removed during the 2026-12-01 source audit.


test("escaped ':' in occurrencePath and '\\/' in cell/net/pin names resolve and count accurately", () => {
  const modules = parseVerilog(`
module Leaf (input a, output y);
  BUF \\u_dp_add_0/u_buf_0  (.A(a), .Z(y));
endmodule
module Top (input a, output y);
  Leaf \\u_blk:0  (.a(a), .y(y));
endmodule`).modules;
  const leaf = modules.find((m) => m.name === "Leaf");

  const timing = parseTimingLog(JSON.stringify({
    module: "Top",
    points: {
      "\\u_blk:0 /u_dp_add_0\\/u_buf_0/A": { at: 0.25, rt: 0.15, slack: -0.1, kind: "pin" }
    }
  }));
  const occGraph = buildWorkspaceGraph(leaf, {
    timing,
    moduleLibrary: modules,
    occurrenceRootModuleName: "Top",
    occurrencePath: ["\\u_blk:0 "]
  });
  const escapedCell = occGraph.nodes.find((n) => n.kind === "cell");
  assert.equal(escapedCell?.timing?.pins?.A?.slack, -0.1);

  // Direct module test for escaped '\/' in net and pin names
  const [netMod] = parseVerilog(`
module net_slash_mod (input a, output y);
  wire \\u_dp_add_0/w_gen_1207 ;
  BUF u_drv (.A(a), .Z(\\u_dp_add_0/w_gen_1207 ));
  BUF \\u_dp_add_0/u_buf_1  (.\\a/b (\\u_dp_add_0/w_gen_1207 ), .Z(y));
endmodule`).modules;
  const slashTiming = parseTimingLog(JSON.stringify({
    module: "net_slash_mod",
    points: {
      "u_dp_add_0\\/w_gen_1207": { at: 0.35, rt: 0.20, slack: -0.15, kind: "net" },
      "u_dp_add_0\\/u_buf_1/a\\/b": { at: 0.40, rt: 0.10, slack: -0.30, kind: "pin" },
      "u_dp_add_0\\/u_buf_1/Z": { at: 0.45, rt: 0.10, slack: -0.35, kind: "pin" }
    }
  }));
  assert.equal(slashTiming.instanceCount, 2);
  const netGraph = buildWorkspaceGraph(netMod, { timing: slashTiming });
  assert.equal(netGraph.nodes.find((n) => n.label === "u_drv")?.timing?.pins?.Z?.slack, -0.15);
  assert.equal(netGraph.nodes.find((n) => n.label === "\\u_dp_add_0/u_buf_1")?.timing?.pins?.["a/b"]?.slack, -0.30);
});

// Historical test containing a retired design input removed during the 2026-12-01 source audit.


test("timing annotation is invariant to record order and scales boundedly for 1000 cells", () => {
  const cellCount = 1000;
  const cells = [];
  const entries = [];
  for (let i = 0; i < cellCount; i += 1) {
    const inst = `u_cell_${i}`;
    cells.push(`  BUF ${inst} (.A(a), .Z(y_${i}));`);
    entries.push([`${inst}/A`, { at: 0.1, rt: 0.0, slack: i === 500 ? -0.5 : 0.2, kind: "pin" }]);
    entries.push([`${inst}/Z`, { at: 0.2, rt: 0.0, slack: i === 500 ? -0.5 : 0.1, kind: "pin" }]);
    entries.push([`net_${i}`, { at: 0.3, rt: 0.4, slack: 0.1, kind: "net" }]);
    entries.push([`other_wrap/sub_${i}/A`, { at: 0.4, rt: 0.5, slack: 0.1, kind: "pin" }]);
    entries.push([`u_unmatched_${i}/Z`, { at: 0.5, rt: 0.6, slack: 0.1, kind: "pin" }]);
  }
  const modSource = `module scale_top (input a, output ${Array.from({ length: 10 }, (_, i) => `y_${i}`).join(", ")});\n${cells.join("\n")}\nendmodule`;
  const [mod] = parseVerilog(modSource).modules;

  const forwardTiming = parseTimingLog(JSON.stringify({
    module: "scale_top",
    points: Object.fromEntries(entries)
  }));
  const reverseTiming = parseTimingLog(JSON.stringify({
    module: "scale_top",
    points: Object.fromEntries([...entries].reverse())
  }));

  const startedAt = performance.now();
  const forwardGraph = buildWorkspaceGraph(mod, { timing: forwardTiming });
  const elapsedMs = performance.now() - startedAt;
  const reverseGraph = buildWorkspaceGraph(mod, { timing: reverseTiming });

  assert.ok(elapsedMs < 500, `Expected 1000-cell / 5000-point timing annotation < 500ms, took ${Math.round(elapsedMs)}ms`);
  assert.equal(forwardGraph.nodes.find((n) => n.id === "cell:u_cell_500")?.timing?.worstSlack, -0.5);
  assert.equal(
    forwardGraph.nodes.find((n) => n.id === "cell:u_cell_500")?.timing?.worstPin,
    reverseGraph.nodes.find((n) => n.id === "cell:u_cell_500")?.timing?.worstPin,
    "equal worstSlack tie-breaking must be invariant to record order"
  );
  assert.equal(
    forwardGraph.nodes.find((n) => n.id === "cell:u_cell_500")?.timing?.worstSlack,
    reverseGraph.nodes.find((n) => n.id === "cell:u_cell_500")?.timing?.worstSlack
  );
});

test("known timing units convert all metrics and preserve individual file attribution", () => {
  const ns = { ...parseTimingLog('@module top\n@unit ns\npoint at rt slack delay slew\na 2 3 1 4 5'), fileName: "first" };
  const ps = { ...parseTimingLog('@module top\n@unit ps\npoint at rt slack delay slew\nb 250 750 500 40 30'), fileName: "second" };
  const merged = mergeTimingDatasets([ns, ps]);
  assert.equal(merged.unit, "ns");
  assert.deepEqual(["at", "rt", "slack", "delay", "slew"].map((k) => merged.records[1][k]), [.25, .75, .5, .04, .03]);
  assert.equal(ps.records[0].slack, 500);
  assert.deepEqual(merged.records.map((r) => r.fileName), ["first", "second"]);
  assert.equal(mergeTimingDatasets([ps]).records[0].fileName, "second");
  const mixed = mergeTimingDatasets([ns, { ...ps, unit: "unknown" }]);
  assert.equal(mixed.records.length, 1);
  assert.equal(mixed.diagnostics[0].code, "incompatible-timing-units");
  assert.equal(mixed.diagnostics[0].fileName, "second");
});

test("timing lexical rules preserve escaped identifiers and quoted CSV fields", () => {
  const timing = parseTimingLog([
    '@module top', 'point,slack',
    '\\u_mux#0 /Y,1 # trail', '\\n,1 /A,2', "'quoted,part',3",
    '"foo\\\\",4', '\\quote"# /Q 5'
  ].join("\n"));
  assert.deepEqual(timing.records.map((r) => [r.point, r.slack]), [
    ["\\u_mux#0/Y", 1], ["\\n,1/A", 2], ["quoted,part", 3], ["foo\\\\", 4], ['\\quote"#/Q', 5]
  ]);
  const json = parseTimingLog('# header\n// generated\n{"points":{"a":[2,3]},"modules":{"bad":{"points":[]}}}');
  assert.equal(json.records[0].point, "a");
  assert.equal(json.diagnostics[0].code, "invalid-points");
});

test("compact CSV after an escaped point retains column alignment and invalid-field attribution", () => {
  const timing = parseTimingLog([
    "@module nested", "point,at,rt,slack",
    "\\u_dp_add_0/w_gen_1207,0.000,0.250,0.250",
    "u_stage1/\\u_leaf$0/A, 0.120, 0.280, 0.160",
    "\\n,1 /A,1,2,3 # literal comma in the escaped name",
    "\\foo#pin,4,5,1 // trailing comment",
    "\\bad/A,1,broken,2",
    "\\n,1 , 1, 2, 3",
    "\\mixed/A,0.125 , 0.250 , 0.125"
  ].join("\n"));
  assert.deepEqual(timing.records.map(({ point, at, rt, slack }) => [point, at, rt, slack]), [
    ["\\u_dp_add_0/w_gen_1207", 0, 0.25, 0.25],
    ["u_stage1/\\u_leaf$0/A", 0.12, 0.28, 0.16],
    ["\\n,1/A", 1, 2, 3], ["\\foo#pin", 4, 5, 1],
    ["\\n,1", 1, 2, 3], ["\\mixed/A", 0.125, 0.25, 0.125]
  ]);
  assert.deepEqual(timing.diagnostics.map(({ code, point, module, field, line }) =>
    [code, point, module, field, line]), [["invalid-number", "\\bad/A", "nested", "rt", 7]]);
});

test("unit conversion rounds timing metrics equally within and across reports", () => {
  for (const [first, second, value, expected] of [["ps", "ns", 0.29, 290], ["ns", "ps", 123.4, 0.1234]]) {
    const prefix = "@unit " + first + "\npoint at rt slack delay slew\na 0 0 0 0 0\n";
    const row = "@unit " + second + "\npoint at rt slack delay slew\nb " + Array(5).fill(value).join(" ");
    for (const dataset of [parseTimingLog(prefix + row), mergeTimingDatasets([parseTimingLog(prefix), parseTimingLog(row)])]) {
      const { at, rt, slack, delay, slew } = dataset.records[1];
      assert.deepEqual([at, rt, slack, delay, slew], Array(5).fill(expected));
    }
  }
});

test("rejected timing datasets cannot set the unit, format or stage of a merge", () => {
  const good = { ...parseTimingLog("@unit ps\n@stage pre_map\npoint slack\na 3"), fileName: "good" };
  const bad = { ...good, format: "json", stage: "post_layout", unit: "ticks", fileName: "bad" };
  for (const inputs of [[good, bad], [bad, good]]) {
    const merged = mergeTimingDatasets(inputs);
    assert.deepEqual([merged.unit, merged.format, merged.stage], ["ps", "tabular", "pre_map"]);
    assert.deepEqual(merged.records.map(({ fileName }) => fileName), ["good"]);
    assert.deepEqual(merged.diagnostics.map(({ code, fileName }) => [code, fileName]), [["incompatible-timing-units", "bad"]]);
  }
});

test("badge lookup handles absent pins and resolves canonical pin names before an empty key", () => {
  const node = { ref: { pins: [{ pin: "Z" }] }, pinDirections: { Z: { direction: "output" } } };
  const annotate = (pins) => annotateTimingBadges({ pins }, undefined, undefined, node, {});
  assert.deepEqual(annotate(null).badges, []);
  assert.deepEqual(annotate(undefined).badges, []);
  const timing = annotate({ "": { pin: "", slack: -2 }, Z: { pin: "Z", slack: -1 } });
  assert.deepEqual(timing.badges.map(({ pin, value }) => [pin, value]), [["Z", -1]]);
});

test("alias timing and prototype-shaped names resolve identically in reversed report order", () => {
  const mod = parseVerilog("module aliases(input toString,output y); wire constructor,valueOf;" +
    " assign constructor=toString; assign valueOf=toString; BUF u(.A(valueOf),.Y(y)); endmodule").modules[0];
  const rows = ["constructor -1 net", "valueOf -3 net", "toString -3 net"];
  const build = (rows) => buildWorkspaceGraph(mod, { showAssigns: true, timing:
    parseTimingLog("@module aliases\npoint slack kind\n" + rows.join("\n")) });
  const [first, reverse] = [build(rows), build(rows.toReversed())];
  assert.deepEqual(reverse.netTiming, first.netTiming);
  assert.equal(first.netTiming.toString.slack, -3);
  assert.equal(first.netTiming.toString.point, "toString");
});

test("multiple cell drivers produce a bounded ambiguity diagnostic and no arbitrary timing assignment", () => {
  const mod = parseVerilog("module many(input a,output y); BUF u(.A(a),.Y(y)); BUF v(.A(a),.Y(y)); endmodule").modules[0];
  const graph = buildWorkspaceGraph(mod, { timing: parseTimingLog("@module many\npoint slack kind\ny 1 net") });
  assert.equal(graph.timingSummary.diagnostics.unresolvedPins.reasons["multiple-net-drivers"], 1);
  assert.equal(graph.timingSummary.matchedRecordCount, 0);
});
