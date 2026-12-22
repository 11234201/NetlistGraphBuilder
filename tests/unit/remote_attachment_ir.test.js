import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseTextInput } from "../../native/file_ir/parse_text.js";
import { createModuleWorker } from "../helpers/module_worker.js";
import { createCompareSideTiming } from "../../src/app/compare_side_timing.js";
import { createInputController } from "../../src/app/input_controller.js";
import { resolveLayoutGoldenModule } from "../../src/app/layoutGoldenImport.js";
import { createLibraryWorkspaceRefresh } from "../../src/app/library_workspace_refresh.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createRemoteCellConfigImport } from "../../src/app/remote_cell_config.js";
import { createRemoteFileImport } from "../../src/app/remote_file_import.js";
import { createTimingInput } from "../../src/app/timing_input_controller.js";
import { runCooperativeTask } from "../../src/application/cooperative_task.js";
import { createImportRequests } from "../../src/application/import_requests.js";
import { createCellConfigUseCases } from "../../src/domains/netlist/cell_config_use_cases.js";
import { getLayoutGoldenState } from "../../src/domains/netlist/layout_golden.js";
import { importTimingText } from "../../src/domains/netlist/parse_runtime.js";
import { prepareRemoteAttachment } from "../../src/domains/netlist/remote_attachment.js";
import { importTimingSource } from "../../src/domains/netlist/timing_import.js";
import { createFileIrReader, encodeFileIrFrames } from "../../src/foundation/file_ir_frames.js";
import { createEmptyCellConfig, parseCellConfig } from "../../src/infer/cellConfig.js";
import { saveStoredCellConfig } from "../../src/persistence/cell_config_storage.js";

function receive(kind, model) {
  const descriptor = { id: "test", kind };
  const read = createFileIrReader(descriptor);
  for (const frame of encodeFileIrFrames(model, descriptor)) {
    const result = read(JSON.parse(JSON.stringify(frame)));
    if (frame.done) return result;
  }
  assert.fail("Missing attachment");
}

const first = "@module top\npoint at rt slack\nu/Y 1 0 -1";
const next = "@module __proto__\n@unit ps\npoint at rt slack\nu/Y 1000 0 -1000";
const timing = (text, name) => prepareRemoteAttachment("timing", receive("timing", importTimingSource(text, { name })),
  { name, size: Buffer.byteLength(text), execute: runCooperativeTask });

test("timing IR frames omit rejected directives and invalid metric values in direct and auto imports", async () => {
  const name = "run.rpt";
  for (const [kind, text] of [
    ["timing", first + "\n@! withheld_timing_row\nbad/Y 1 withheld_timing_row 0"],
    ["auto", '{"stage":"withheld_timing_row","points":{"u/Y":[1,0,-1],"bad/Y":[1,"withheld_timing_row",0]}}']
  ]) {
    const descriptor = {kind, id:"wire"};
    const model = parseTextInput(kind, text, name);
    const frames = [...encodeFileIrFrames(model, descriptor)];
    assert.doesNotMatch(JSON.stringify(frames), /withheld_timing_row/);
    const result = receive(kind, model);
    const imported = await prepareRemoteAttachment("timing", kind === "auto" ? result.model : result, {
      name, size:Buffer.byteLength(text), execute:runCooperativeTask
    });
    assert.deepEqual(imported, importTimingSource(text, {name}));
    assert.equal(imported.summary.recordCount, 1);
    assert.equal(imported.summary.diagnosticCount, 2);
  }
});

test("files import consumes server attachments in order and generic JSON cannot change Cell Config", async () => {
  const frames = new Map(), failures = [];
  const input = (kind, name, text, value = parseTextInput(kind, text, name)) => {
    const source = { kind, id: name, version: 1, compressed: false, size: Buffer.byteLength(text) };
    if (kind === "auto") source.serverRef = "opaque-auto-file-id";
    frames.set(name, [...encodeFileIrFrames(value, source)]);
    return { name, source };
  };
  const state = { compare: { active: false } };
  const { loadQuickInputText } = createInputController({ state, services: { setStatus() {} } });
  const run = createRemoteFileImport({
    context: () => ({ mode: "Single", documentVersion: 1 }), importRequests: createImportRequests(),
    readFrame: ({ inputId, index }) => ({ frame: frames.get(inputId)[index] }),
    loadText: loadQuickInputText, loadCellConfig: () => assert.fail("implicit config import"),
    logFile(error, name, id, details) { failures.push({ error, name, id, details }); }
  });
  const batch = files => run({ id: "batch", name: "files import", files, opts: {} });
  const result = await batch([input("timing", "one.rpt", first),
    input("auto", "extra.json", '{"unit":"ps","module":"__proto__","points":{"u/Y":[1000,0,-1000]}}')]);
  assert.deepEqual(result.files.map(file => file.status), ["committed", "committed"]);
  assert.equal(state.timing.records.length, 2);
  assert.equal(state.timing.scopes.__proto__[0].slack, -1);
  const config = createEmptyCellConfig();
  assert.throws(() => input("auto", "config.json", JSON.stringify(config)), /Golden/);
  const forged = input("auto", "config.json", "{}", { kind: "cell-config", model: config });
  await assert.rejects(batch([forged]), { code: "IMPORT_FAILED" });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].error.code, "INVALID_INPUT_SOURCE");
  assert.equal(failures[0].details.fileName, "config.json");
  assert.equal(failures[0].details.fileIndex, 0);
  assert.equal(failures[0].id, "batch");
  // An unidentified input could be the missing design. Keep the timing
  // attachment off the old document and point the error at the second file.
  await assert.rejects(batch([input("timing", "one.rpt", first), forged]), error => {
    assert.deepEqual(error.files.map(file => file.status), ["skipped", "failed"]);
    return error.code === "IMPORT_FAILED";
  });
  assert.equal(failures.length, 2);
  assert.equal(failures[1].details.fileIndex, 1);
});

for (const side of [null, "left", "right"]) test("Timing open and add isolate " + (side || "shared") + " reports", async () => {
  const compare = { active: true, sideTiming: { left: {}, right: {} }, sideTimingLabels: {}, timingBadgeChoices: {},
    timingBadgePositions: {} };
  const state = { compare, timing: {} };
  const before = [state.timing, compare.sideTiming.left, compare.sideTiming.right];
  const logs = [];
  const load = createTimingInput({ state, activity: { forSignal() {} },
    compareSideActions: createCompareSideTiming({ readCompare: () => compare, elements: {}, readTiming: () => state.timing }),
    services: {
      logProcess(_level, _phase, _message, details) { if (details.code === "timing.parsed") logs.push(details); },
      renderStats() {}, setStatus() {},
      renderCompareGraphs({ viewCandidate, onCommitted }) { viewCandidate.commit(); onCommitted({}); }
    } });
  const read = () => side ? compare.sideTiming[side] : state.timing;
  const open = await timing(first, "first.rpt"), added = await timing(next, "next.rpt");
  await load(undefined, "first.rpt", { compareSide: side, preparedAttachment: open });
  assert.equal(read(), open.timing);
  await load(undefined, "next.rpt", { compareSide: side, append: true, preparedAttachment: added });
  assert.equal(read().recordCount, 2);
  assert.deepEqual(logs.map(log => log.recordCount), [1, 1]);
  assert.equal(open.timing.recordCount, 1);
  assert.equal(added.timing.records[0].slack, -1000);
  assert.equal(read().records[1].slack, -1);
  assert.equal(read().scopes.__proto__[0], read().records[1]);
  assert.equal(Object.getPrototypeOf(read().scopes), null);
  if (side) {
    assert.equal(compare.sideTimingLabels[side], "first.rpt + next.rpt");
    assert.equal(state.timing, before[0]);
  }
  if (side !== "left") assert.equal(compare.sideTiming.left, before[1]);
  if (side !== "right") assert.equal(compare.sideTiming.right, before[2]);
});

test("a prepared report merges in the Worker without reparsing, including path-only and global scopes", async () => {
  const messages = [], phases = [];
  const options = { workerFactory: () => createModuleWorker(new URL("../../src/domains/netlist/parse_worker.js", import.meta.url), messages),
    onProgress: step => phases.push(step.phase) };
  const global = await timing("point,at,rt\nu/Y,1,0", "a.csv");
  const named = await timing("@module __default__\npoint\tat\trt\nu/Y\t1\t0", "b.tsv");
  const result = await importTimingText("must never be sent", { ...options, preparedAttachment: named, existingTiming: global.timing });
  assert.equal(result.timing.scopes[""][0], result.timing.records[0]);
  assert.equal(result.timing.scopes.__default__[0], result.timing.records[1]);
  const paths = await timing('{"unit":"ps","paths":[{},{"starts":["in"],"ends":["out"],"slack":-30}]}', "paths.json");
  const merged = await importTimingText(undefined, { ...options, preparedAttachment: paths, existingTiming: result.timing });
  assert.equal(merged.timing.paths[0].slack, -0.03);
  assert.equal(merged.summary.recordCount, 0);
  assert.equal(merged.summary.diagnosticCount, 1);
  assert.equal(merged.timing.paths[0].rootModuleName, null);
  assert.ok(Object.isFrozen(merged.timing.records[0]));
  assert.deepEqual(phases, ["index", "index"]);
  assert.ok(messages.length === 2 && messages.every(request => !Object.hasOwn(request, "text")));
});

test("invalid Timing structure, duplicate records in place of aliases and cancelled work cannot be adopted", async () => {
  assert.throws(() => importTimingSource("@unit ms\nu/Y 1 0 -1"), /unsupported time unit/);
  assert.throws(() => importTimingSource(""), /no timing/);
  const options = { name: "a.rpt", size: Buffer.byteLength(next) };
  const input = importTimingSource(next, options);
  for (const damage of [
    m => { m.source.text = next; }, m => { m.source.name = "other"; }, m => { m.timing.unit = "fs"; },
    m => { m.summary.recordCount++; }, m => { m.timing.records[0].slack = Infinity; },
    m => { m.timing.scopes.__proto__[0] = { ...m.timing.records[0] }; },
    m => { m.timing.scopes = { ...m.timing.scopes }; }, m => { m.timing.paths.push({}); m.timing.pathCount++; }
  ]) {
    const model = receive("timing", input);
    damage(model);
    await assert.rejects(prepareRemoteAttachment("timing", model, options), { code: "netlist.invalid-attachment" });
  }
  const controller = new AbortController();
  await assert.rejects(prepareRemoteAttachment("timing", receive("timing", input), { ...options, signal: controller.signal,
    execute: (steps, opts) => runCooperativeTask(steps, { ...opts, yieldControl: () => controller.abort() }) }), { name: "AbortError" });
});

test("failed prepared merge reports the original error once in Process Log and JSONL and keeps the committed dataset", async () => {
  const error = new Error("merge failed", { cause: new Error("bad index") });
  const previous = { get records() { throw error; } };
  const state = { timing: previous, document: { documentId: "d", sourceRevision: 8 } };
  const log = createProcessLog();
  const load = createTimingInput({ state, services: { logProcess(level, phase, message, details) {
    log.append({ level, phase, message, details });
  } } });
  const options = { append: true, preparedAttachment: await timing(first, "one") };
  assert.throws(() => load(undefined, "one", options), failure => failure === error);
  assert.throws(() => load(undefined, "one", { ...options, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(state.timing, previous);
  const rows = log.entries({ level: "error" });
  assert.equal(rows.length, 1);
  const { details } = JSON.parse(log.toJsonLines({ level: "error" }));
  assert.equal(details.error.message, "merge failed");
  assert.equal(details.error.cause.message, "bad index");
  assert.equal(details.code, "timing.parse-failed");
  assert.equal(details.documentId, "d");
  assert.equal(details.documentRevision, 8);
  assert.equal(details.recovery, "retained-previous-view");
});

test("Golden transfers only restore fields and gives the workspace private geometry, overrides and badges", async () => {
  const value = { kind: "netlist-layout-golden", version: 5, moduleName: "top",
    sourceIdentity: { name: "chip.v", size: 10, fingerprint: "first" },
    projection: { connectionMode: "bus", version: 1 }, svgSnapshot: "discard",
    nodes: [{ id: "bus-join:old", x: 10, y: 5 }, { id: "expression", stableGeometry: false, x: 12, y: 2 },
      { id: "u", x: -40, y: -10, width: 80, height: 48 }, { id: "bad", x: "bad", y: 1 }],
    layoutOptions: { graphOverrides: { nodeProperties: { u: { title: "ok", raw: "discard" }, expression: { label: "gone" } } },
      timingBadgeChoices: { u: [{ metric: "at", pin: "Y", raw: "discard" }] },
      display: { debug: true, presentationPolicy: { debug: "discard", connectionMode: "bus" },
        expandedGroupIds: ["legacy"], focusedRootRefs: [{ documentId: "d", unitId: "top", kind: "cell", localId: "u", raw: "discard" }] } } };
  const { golden, ...expected } = getLayoutGoldenState(JSON.stringify(value));
  const model = receive("golden", expected);
  const candidate = await prepareRemoteAttachment("golden", model, { execute: runCooperativeTask });
  assert.deepEqual(candidate, expected);
  assert.doesNotMatch(JSON.stringify(candidate), /discard|debug/);
  assert.equal(candidate.nodePositions.size, 1);
  assert.equal(candidate.nodePositions.get("u").x, -40);
  assert.equal(candidate.skippedAmbiguousGeometry, 1);
  assert.equal(candidate.skippedBusAdapterGeometry, 1);
  assert.equal(candidate.layoutPolicy.spacing.topPadding, 160);
  candidate.nodePositions.get("u").y = 99;
  candidate.nodeSizes.delete("u");
  candidate.graphOverrides.nodeProperties.u.title = "updated";
  candidate.timingBadgeChoices.u[0].pin = "A";
  assert.deepEqual(model, expected);
  assert.throws(() => resolveLayoutGoldenModule({ modules: [{ name: "top" }] }, candidate,
    { sourceIdentity: { fingerprint: "second" } }), { code: "GOLDEN_SOURCE_MISMATCH" });
  assert.throws(() => getLayoutGoldenState({ ...value, version: 6 }), /Unsupported Golden version/);
  for (const bad of [{ golden }, { skippedBusAdapterGeometry: -1 }, { nodePositions: new Map([["u", { x: NaN, y: 1 }]]) }])
    await assert.rejects(prepareRemoteAttachment("golden", { ...model, ...bad }), { code: "netlist.invalid-attachment" });
});

test("operator IR retains interface evidence without carrying nested archive extensions", async () => {
  const raw = { archive: { body: "discard" } };
  const profile = {
    ...raw, id: "profile", source: "config", family: "ADD", provenance: "premapped", requiredProperties: ["signed"],
    ports: [{ ...raw, name: "A", role: "data", direction: "input", optional: false, order: 0 },
      { name: "Y", role: "result", direction: "output" }],
    checks: [{ ...raw, kind: "constant", pin: "Y", width: 1, pins: raw }, { kind: "equal", pins: ["A", "Y"], pin: raw },
      { kind: "sum", pin: "Y", pins: ["A"], width: raw }]
  };
  const config = { ...createEmptyCellConfig(), operatorProfiles: {
    aliases: [{ ...raw, type: "alias", family: "ADD", profile }], definitions: { ["__proto__"]: profile },
    properties: { alias: { signed: { ...raw, source: "config", value: false },
      slice: { source: "config", value: { ...raw, offset: 0, origin: "lsb" } } } },
    namespaces: [], logicalConstants: false
  } };
  const model = parseTextInput("cell-config", JSON.stringify(config), "operator.json");
  assert.doesNotMatch(JSON.stringify(model), /discard|archive/);
  const accepted = await prepareRemoteAttachment("cell-config", receive("cell-config", model));
  assert.deepEqual(accepted, model);
  const { aliases, definitions, properties } = accepted.operatorProfiles;
  assert.deepEqual(definitions.__proto__, aliases[0].profile);
  assert.deepEqual(definitions.__proto__.ports[0], { name: "A", role: "data", direction: "input", optional: false, order: 0 });
  assert.deepEqual(definitions.__proto__.checks, [{ kind: "constant", pin: "Y", width: 1 },
    { kind: "equal", pins: ["A", "Y"] }, { kind: "sum", pin: "Y", pins: ["A"] }]);
  assert.deepEqual(properties.alias.slice.value, { offset: 0, origin: "lsb" });
  assert.equal(properties.alias.signed.value, false);
});

for (const compare of [false, true]) test("prepared operator config commits only with a ready " + (compare ? "Compare" : "Single") + " canvas", async () => {
  const incoming = parseCellConfig(readFileSync(new URL("../fixtures/multibit/01_vector_mux_cell_config.json", import.meta.url), "utf8"));
  const preparedAttachment = await prepareRemoteAttachment("cell-config", receive("cell-config", incoming));
  const before = { ...createEmptyCellConfig(), operatorProfiles: { aliases: [{ type: "OP_MUX", family: "ADD" }] } };
  let current = before, stored = JSON.stringify(before), saves = 0, outcome = "cancel";
  const failure = new Error("quota");
  const storage = { setItem(_key, value) { if (outcome === "quota") throw failure; stored = value; saves++; } };
  function render({ viewCandidate, onCancelled, onFailed, onCommitted, onRendered }) {
    assert.equal(current, before);
    const proposed = viewCandidate[compare ? "compare" : "single"].cellConfig;
    assert.equal(proposed.operatorProfiles.definitions.OP_MUX.family, "MUX");
    if (outcome === "cancel") return onCancelled();
    if (outcome === "render") return onFailed(new Error("layout"));
    viewCandidate.commit();
    (onCommitted || onRendered)();
  }
  const apply = createRemoteCellConfigImport({
    useCases: createCellConfigUseCases({ save: bundle => saveStoredCellConfig(bundle, storage) }),
    read: () => current, write: value => { current = value; },
    refresh: createLibraryWorkspaceRefresh({ cancelJobs() {}, readContext: () => ({ compareActive: compare, hasModule: true }),
      renderCompare: render, renderSingle: (_id, options) => render(options) })
  });
  const file = { name: "cell.json", get text() { assert.fail("unexpected source read"); } };
  await assert.rejects(apply(file, { preparedAttachment }), { code: "CELL_CONFIG_CONFLICT" });
  const replace = { preparedAttachment, "on-conflict": "replace" };
  await assert.rejects(apply(file, replace), { name: "AbortError" });
  outcome = "render";
  await assert.rejects(apply(file, replace), /layout/);
  outcome = "quota";
  await assert.rejects(apply(file, replace), error => error === failure);
  assert.equal(current, before);
  assert.deepEqual(JSON.parse(stored), before);
  outcome = "accept";
  await apply(file, replace);
  assert.equal(saves, 1);
  assert.equal(current.operatorProfiles.definitions.OP_MUX.family, "MUX");
  assert.deepEqual(JSON.parse(stored), current);
  await assert.rejects(prepareRemoteAttachment("cell-config", JSON.stringify(incoming)), { code: "netlist.invalid-attachment" });
});
