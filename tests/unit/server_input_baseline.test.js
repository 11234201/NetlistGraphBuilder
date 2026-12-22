import assert from "node:assert/strict";
import test from "node:test";
import { createModuleWorker } from "../helpers/module_worker.js";
import { assertEquivalentInput, parseBrowserInput, serverInputSamples } from "../support/server_input_baseline.js";
import { detectQuickInputKind } from "../../src/app/quickInput.js";
import { importAigDocument } from "../../src/domains/aig/parse_runtime.js";
import { applyAigLevelFile } from "../../src/domains/aig/aig_level.js";
import { mergeImportedTiming, importTimingSource } from "../../src/domains/netlist/timing_import.js";
import { createEmptyCellConfig, mergeCellConfigs } from "../../src/infer/cellConfig.js";

const samples = serverInputSamples();
const file = name => samples.find(item => item.name === name);
const parse = name => parseBrowserInput(file(name));
const netlistWorker = () => createModuleWorker(new URL("../../src/domains/netlist/parse_worker.js", import.meta.url));
const aigWorker = () => createModuleWorker(new URL("../../src/domains/aig/parse_worker.js", import.meta.url));

test("P0 references cover all seven domains and match the existing browser import Workers", async () => {
  assert.deepEqual(new Set(samples.map(item => item.kind)),
    new Set(["netlist", "liberty", "timing", "aig", "level", "golden", "cell-config"]));
  const workers = new Map([["netlist", netlistWorker], ["timing", netlistWorker], ["golden", netlistWorker], ["aig", aigWorker]]);
  for (const sample of samples) {
    // Cell Config has its own explicit import route.
    if (sample.kind !== "cell-config") assert.equal(detectQuickInputKind(sample.text, { name: sample.name }), sample.kind);
    const worker = workers.get(sample.kind);
    if (worker) assertEquivalentInput(await parseBrowserInput(sample, worker), await parseBrowserInput(sample));
  }
});

test("invalid references report format-specific failures and JSON parser causes", async () => {
  await assert.rejects(parseBrowserInput({ kind: "netlist", name: "bad.v", text: "" }), /No module declarations/);
  await assert.rejects(parseBrowserInput({ kind: "aig", name: "bad.aag", text: "aag 1 1 0 0 0\n2" }),
    { code: "aig.unsupported-aiger" });
  await assert.rejects(parseBrowserInput({ kind: "golden", name: "broken.json", text: "{" }, netlistWorker),
    error => error.cause?.name === "SyntaxError" && error.cause.stack.includes("parseLayoutGolden"));
  await assert.rejects(parseBrowserInput({ ...file("01_vector_mux_cell_config.json"), text: "{}" }), /Cell Config kind/);
});

test("Netlist preserves escaped instance identities, ordered ports and source coordinates", async () => {
  const { modules: [top] } = await parse("01_vector_mux.v");
  const register = top.cells.find(cell => cell.instance === "q_reg[1]");
  assert.equal(register.instanceDisplayName, "\\q_reg[1]");
  const muxes = top.cells.filter(cell => cell.type === "OP_MUX");
  assert.deepEqual(muxes.map(cell => cell.instance), ["u3", "u5"]);
  assert.deepEqual(muxes[0].pins.map(pin => pin.pin), ["A", "B", "S", "Y"]);
  assert.equal(muxes[0].span.line, 35);
  assert.ok(Object.isFrozen(muxes[0].pins));
});

test("Liberty keeps interface semantics, validation and locations without timing tables", async () => {
  const library = await parse("demo.lib");
  const { pins } = library.cells.ODD;
  assert.equal(Object.getPrototypeOf(library.cells), null);
  assert.equal(pins.R.direction, "output");
  assert.equal(pins.R.function, "X ^ Y");
  assert.equal(pins.R.span.start.line, 3);
  assert.equal(JSON.stringify(library).includes("34567.89"), false);
  const sample = file("demo.lib");
  await assert.rejects(parseBrowserInput({ ...sample, text: sample.text.replace("pin(Y)", "pin(X)") }), /Duplicate/);
});

test("Timing preserves prototype-like scope names, aliasing and ordered path-only reports", async () => {
  const { timing } = await parse("时序.rpt");
  const first = importTimingSource("@module top\npoint at rt slack\nu/Y 1 0 -1", { name: "base.rpt" });
  const merged = mergeImportedTiming(first.timing, timing);
  assert.equal(Object.getPrototypeOf(timing.scopes), null);
  assert.equal(timing.scopes.__proto__[0], timing.records[0]);
  assert.equal(merged.scopes.__proto__[0], merged.records[1]);
  assert.deepEqual(merged.records.map(row => row.slack), [-1, -1]);
  assert.equal(timing.records[0].slack, -1000);
  const paths = await parse("paths.json");
  assert.equal(paths.summary.recordCount, 0);
  assert.equal(paths.timing.paths[0].slack, -30);
  await assert.rejects(parseBrowserInput({ ...file("时序.rpt"), text: "@unit unknown\nu/Y 1 0 -1" }), /Unknown @unit/);
});

test("AIG binding retains shared name mappings and separates ordinary Level from CI metadata", async () => {
  const source = file("ci_metadata.blif");
  const graph = await parseBrowserInput(source);
  const row = graph.model.nameMappings[0];
  assert.equal(row.name, "mapped_ci");
  assert.equal(graph.model.nodes.find(node => node.id === row.nodeId).primaryNameMapping, row);
  const level = await parse("ci_metadata.level");
  assert.deepEqual(level.rows[0].metrics, { at: 5, slack: -2 });
  const ci = file("ci_metadata.csv");
  const { rows } = await parseBrowserInput(ci);
  assert.deepEqual(rows.map(item => item.newCiLv), [5, 3, 2, 0]);
  assert.equal(rows[1].fields.find(field => field.name === "score").value, "1.20");
  const updated = applyAigLevelFile(graph, ci);
  assert.equal(updated.analysis.depth, 7);
  assert.equal(updated.model.edges, graph.model.edges);
  assert.equal(graph.levelFile, undefined);
  const worker = await importAigDocument({ ...source, levelFile: ci }, { workerFactory: aigWorker });
  assertEquivalentInput(worker.model, updated);
  const dot = await parse("shared_cone.dot");
  assert.throws(() => applyAigLevelFile(dot, ci), { code: "aig.level-ci-domain" });
  await assert.rejects(parseBrowserInput({ ...ci, text: "ci,newCiLv\nn10,-1" }), error =>
    error.code === "aig.level-value" && error.diagnostic.line === 2 && error.diagnostic.column === 5);
});

test("Golden exposes editable geometry and badges while Cell Config conflicts stay explicit", async () => {
  const view = await parse("view.json");
  assert.equal(Object.hasOwn(view, "golden"), false);
  assert.deepEqual(view.nodePositions.get("cell:u3"), { x: 25, y: -50 });
  view.timingBadgeChoices.u3[0].metric = "slack";
  assert.equal((await parse("view.json")).timingBadgeChoices.u3[0].metric, "at");
  const incoming = await parse("01_vector_mux_cell_config.json");
  const current = { ...createEmptyCellConfig(), operatorProfiles: { aliases: [{ type: "OP_MUX", family: "ADD" }] } };
  const { bundle, conflicts } = mergeCellConfigs(current, incoming);
  assert.ok(conflicts.some(item => item.includes("OP_MUX")));
  assert.equal(bundle.operatorProfiles.definitions.OP_MUX.family, "MUX");
  assert.equal(current.operatorProfiles.aliases[0].family, "ADD");
});

test("the reference comparison rejects wrong pins, units, shared references, defaults and container types", async () => {
  const netlist = await parse("01_vector_mux.v");
  const edited = structuredClone(netlist);
  edited.modules[0].cells[0].pins[0].pin = "wrong";
  const { timing } = await parse("时序.rpt");
  const scopes = Object.assign(Object.create(null), timing.scopes, { ["__proto__"]: [{ ...timing.records[0] }] });
  for (const [actual, expected] of [
    [edited, netlist],
    [{ ...timing, unit: "ns" }, timing],
    [{ ...timing, scopes }, timing],
    [{ ...timing.scopes }, timing.scopes],
    [{}, { missing: undefined }],
    [{}, new Map()]
  ]) assert.throws(() => assertEquivalentInput(actual, expected), assert.AssertionError);
});
