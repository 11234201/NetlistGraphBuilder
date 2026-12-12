import assert from "node:assert/strict";
import test from "node:test";
import { createAppState } from "../../src/app/appState.js";
import { createSessionSnapshot, getSessionTimingDisplayPolicy } from "../../src/app/sessionState.js";
import { createPreferencesController } from "../../src/app/preferences_controller.js";
import { createTimingDisplayController } from "../../src/ui/timing_display_controller.js";
import { renderTimingPanel } from "../../src/ui/timingPanel.js";
import { renderSchematicSvg } from "../../src/domains/netlist/netlist_scene.js";
import { getTimingBadgeLayout } from "../../src/domains/netlist/netlist_timing_badge.js";
import { annotateGraphTiming } from "../../src/timing/timingAnnotation.js";
import { mergeTimingDatasets, parseTimingLog } from "../../src/timing/timingParser.js";

const port = { id: "output:y", kind: "output", label: "y", ref: { name: "y" },
  x: 200, y: 10, width: 114, height: 32 };
const cell = { id: "cell:u_join", kind: "cell", label: "u_join", gateKind: "nand",
  ref: { instance: "u_join", pins: [{ pin: "A1" }] }, pinDirections: { A1: { direction: "input" } },
  x: 20, y: 10, width: 120, height: 80, ports: [{ pin: "A1", side: "left", direction: "input", x: 0, y: 40 }] };
const graph = { moduleName: "top", nodes: [cell, port], edges: [], width: 345, height: 120 };
const report = (unit, slack, extra = "") => parseTimingLog(`@module top
@unit ${unit}
point at rt slack
u_join/A1 0 - ${slack}
y 0 - ${slack}
${extra}`);

test("one ns threshold applies to cells, pins and ports in each report's own unit", () => {
  const ns = report("ns", 0.02), ps = report("ps", 20);
  for (const [dataset, critical, threshold] of [
    [ns, true, 0.05], [ps, true, 50], [report("ps", 50), false, 50],
    [report("ns", "-"), false, 0.05], [report("ns", -1), true, 0.05],
    [mergeTimingDatasets([ns, ps]), true, 0.05], [mergeTimingDatasets([ps, ns]), true, 50],
    [{ ...ns, format: "provider", providerBinding: { unit: "ps" } }, true, 0.05]
  ]) {
    const annotated = annotateGraphTiming(graph, dataset, { displayPolicy: { threshold: 0.05 } });
    assert.equal(annotated.timingSummary.policy.threshold, 0.05);
    for (const { timing } of annotated.nodes) {
      assert.equal(timing.slackThreshold, threshold);
      assert.equal(timing.isCritical, critical);
      assert.equal(Object.values(timing.pins)[0].isCritical, critical);
    }
    assert.match(renderTimingPanel(annotated.nodes[0], []), new RegExp("Slack \\(" + dataset.unit + "\\)"));
    assert.match(renderSchematicSvg(annotated), new RegExp("slack [^<]+" + dataset.unit));
  }
  assert.equal(graph.nodes[0].timing, undefined);
});

test("Worst Slack selects the lowest output independently of connection and report order", () => {
  for (const [first, second, winner] of [
    ["0.1", "-0.02", "CO"], ["-0.02", "0.1", "S"], ["-0.02", "-0.02", "CO"], ["-", "-0.02", "CO"]
  ]) {
    const rows = ["u_join/A1 0.1 -0.5", "u_join/S 0.2 " + first, "u_join/CO 0.3 " + second];
    for (const outputs of [["S", "CO"], ["CO", "S"]]) {
      const gate = { ...cell, gateKind: "ha",
        ref: { ...cell.ref, pins: ["A1", ...outputs].map(pin => ({ pin })) },
        pinDirections: { ...cell.pinDirections, S: { direction: "output" }, CO: { direction: "output" } } };
      for (const reportRows of [rows, rows.toReversed()]) {
        const dataset = parseTimingLog("@module top\npoint at slack\n" + reportRows.join("\n"));
        const [node] = annotateGraphTiming({ ...graph, nodes: [gate] }, dataset).nodes;
        assert.equal(node.timing.worstPin, "A1");
        assert.deepEqual(node.timing.badges.map(({ pin, metric, value }) => [pin, metric, value]),
          [["A1", "at", 0.1], [winner, "at", winner === "CO" ? 0.3 : 0.2], [winner, "slack", -0.02]]);
        assert.match(getTimingBadgeLayout(node).lines[0], /slack -0\.020 ns/);
      }
    }
  }
});

test("partial pin reports prefer available input AT and fall back to Slack only for default badges", () => {
  const annotate = (at, options) => annotateGraphTiming(graph,
    parseTimingLog("@module top\npoint at slack\nu_join/A1 " + at + " -0.02"), options).nodes[0].timing;
  assert.deepEqual(annotate("0").badges.map(b => b.label), ["A1 at 0.000"]);
  assert.deepEqual(annotate("-").badges.map(b => b.label), ["A1 slack -0.020"]);
  assert.deepEqual(annotate("-", { badgeChoices: { u_join: [] } }).badges, []);
  assert.deepEqual(annotate("-", { displayPolicy: { metrics: [] } }).badges, []);
});

test("None and metric filters keep manual choices, badge anchor and hover independent of visible badges", () => {
  const dataset = parseTimingLog("@module top\npoint at rt slack\nu_join/A1 1 0 -1\ny 1 0 -1");
  const options = { badgeChoices: { u_join: [{ pin: "A1", metric: "rt" }] }, badgePositions: { u_join: "top-left" } };
  for (const metrics of [[], ["at"], ["rt"], ["at", "rt", "slack"], []]) {
    const result = annotateGraphTiming(graph, dataset, { ...options, displayPolicy: { metrics } });
    const timing = result.nodes[0].timing;
    assert.equal(timing.badgePosition, "top-left");
    assert.equal(timing.isCritical, true);
    assert.deepEqual(timing.badges.map(badge => badge.metric), metrics.includes("rt") ? ["rt"] : []);
    assert.deepEqual(options.badgeChoices.u_join, [{ pin: "A1", metric: "rt" }]);
    const svg = renderSchematicSvg(result);
    assert.match(svg, /A1: at 1\.000, rt 0\.000, slack -1\.000 ns/);
    if (metrics.length === 0) assert.doesNotMatch(svg, /timing-badge/);
  }
});

test("short badges retain full selected values and units in exported descriptions", () => {
  const pin = "W".repeat(60);
  const timing = { isCritical: true, unit: "ns", badges: [
    { pin: "y", metric: "at", value: 0.145 },
    { pin: "y", metric: "slack", value: -0.02 },
    { pin: "y", metric: "slew", value: 0.4 },
    { pin, metric: "rt", value: 0.25 }
  ] };
  const output = { ...port, timing };
  const layout = getTimingBadgeLayout(output);
  assert.match(layout.lines[0], /^! slack -0\.020 ns$/);
  assert.ok(layout.widths[0] <= output.width - 22);
  const box = getTimingBadgeLayout({ ...cell, timing, height: 110 });
  assert.equal(box.lines[1], "rt 0.250 ns");
  assert.ok(box.description.includes(pin));
  const svg = renderSchematicSvg({ ...graph, nodes: [output] });
  assert.match(svg, /aria-label="! at 0\.145 slack -0\.020 slew 0\.400 ns · rt 0\.250 ns"/);
  assert.match(svg, /<title>! at 0\.145 slack -0\.020 slew 0\.400 ns · rt 0\.250 ns<\/title>/);
});

test("Session preserves None and migrates known old units once, keeping unknown thresholds inactive until confirmed", () => {
  const session = { timingDisplayPolicy: { metrics: [], threshold: 50 } };
  const restore = getSessionTimingDisplayPolicy;
  assert.deepEqual(restore({}), { metrics: ["slack"], threshold: 0 });
  assert.deepEqual(restore({ timingDisplayPolicy: { threshold: 0 } }), { metrics: ["slack"], threshold: 0 });
  const state = createAppState();
  const save = policy => createSessionSnapshot({ ...state, timingDisplayPolicy: policy });
  const known = restore({ ...session, timing: { unit: "ps" } });
  assert.deepEqual(known, { metrics: [], threshold: 0.05 });
  assert.equal(save(known).timingDisplayPolicy.thresholdUnit, "ns");
  assert.deepEqual(restore(save(known)), known);
  const unknown = restore(session);
  assert.deepEqual(unknown, { metrics: [], threshold: 0, pendingThreshold: 50 });
  assert.deepEqual(restore(save(unknown)), unknown);
  assert.deepEqual(restore({ ...session, compare: { sideTiming: { left: { unit: "ps" }, right: { unit: "ns" } } } }), unknown);
  const logs = [];
  const noop = () => {};
  const elements = { coneDepthInput: {}, faninDepthInput: {}, fanoutDepthInput: {}, gateSymbolModeSelect: {} };
  const preferences = createPreferencesController({ state, elements, services: {
    singleViewSession: { importQuery: noop, importState: noop }, clamp: Number, setSingleLayoutPolicy: noop,
    layoutSpacingController: { sync: noop }, timingDisplayController: { sync: noop },
    logProcess: (...args) => logs.push(args)
  } });
  preferences.applySessionPreferences(session);
  preferences.applySessionPreferences(session);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], "warning");
  assert.equal(logs[0][3].code, "timing.threshold-unit-unconfirmed");
  const metricSelect = new EventTarget(), thresholdInput = new EventTarget();
  const display = createTimingDisplayController({ elements: { metricSelect, thresholdInput },
    getPolicy: () => state.timingDisplayPolicy, onCommit: policy => { state.timingDisplayPolicy = policy; } });
  display.sync();
  assert.equal(metricSelect.value, "none");
  assert.equal(thresholdInput.value, "");
  metricSelect.value = "at";
  assert.equal(display.commit().pendingThreshold, 50);
  thresholdInput.value = "-0.05";
  assert.deepEqual(display.commit(), { metrics: ["at"], threshold: -0.05 });
});
