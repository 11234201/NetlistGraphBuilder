import assert from "node:assert/strict";
import test from "node:test";
import { createModuleWorker } from "../helpers/module_worker.js";
import { createNetlistImportBatch, importNetlistSources } from "../../src/domains/netlist/parse_runtime.js";
import { createNetlistBatchParser } from "../../src/domains/netlist/parse_request.js";
import { parseNetlistSource, readNetlistSources } from "../../src/domains/netlist/design_merge.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const context = { documentId: "primary", sourceRevision: 9 };
const text = n => `module top(input a,output y); child i(.a(a),.y(y)); endmodule
module child(input a,output y); BUF u${n}(.A(a),.Y(y)); endmodule`;
const file = n => ({ name: "src/" + n + "/same.v", text: text(n) });
const single = (sources, options = context) => importNetlistSources(sources, { ...options, workerFactory: null });

test("batch cancellation before reading does not create a worker or publish stale results", async () => {
  const batch = createNetlistImportBatch({ workerFactory: assert.fail });
  await assert.rejects(batch.importSources([file(0)], { signal: AbortSignal.abort() }), { name: "AbortError" });
  await assert.rejects(batch.importSources([{}], context), /batch sources/);
  batch.dispose();
  await assert.rejects(batch.importSources([file(1)], context), /not available/);
});

test("disposing a busy batch aborts a silent Worker once and ignores late replies", async () => {
  const parent = new AbortController();
  let stops = 0, late;
  const batch = createNetlistImportBatch({ workerFactory: () => ({
    terminate() { stops++; },
    postMessage({ id }) {
      const receive = this.onmessage;
      late = () => receive({ data: { id, progress: { phase: "parse" } } });
    }
  }) });
  const progress = [];
  const pending = batch.importSources([file(0)], { signal: parent.signal, onProgress: event => progress.push(event) });
  batch.dispose();
  batch.dispose();
  assert.equal(stops, 1);
  await assert.rejects(pending, { name: "AbortError" });
  late();
  assert.equal(parent.signal.aborted, false);
  parent.abort();
  assert.deepEqual(progress, []);
  assert.equal(stops, 1);
  await assert.rejects(batch.importSources([file(1)]), /not available/);
});

test("inline disposal from progress also cancels without committing a prefix", async () => {
  const batch = createNetlistImportBatch({ workerFactory: null });
  await assert.rejects(batch.importSources([file(0)], { onProgress: () => batch.dispose() }), { name: "AbortError" });
  await assert.rejects(batch.importSources([file(1)]), /not available/);
});

test("inline reuse leaves duplicate single-source definitions intact for a later merge", async () => {
  const batch = createNetlistImportBatch({ workerFactory: null });
  const duplicate = { name: "ambiguous.v", text: text(0) + "\n" + text(1) };
  for (const sources of [[duplicate], [duplicate, file(2)], [file(0)]]) {
    assert.deepEqual(await batch.importSources(sources, context), single(sources));
  }
  batch.dispose();
});

test("prefix reuse parses a batch once without renaming earlier modules or changing diagnostics", () => {
  let calls = 0;
  const parse = createNetlistBatchParser(source => { calls++; return parseVerilog(source); });
  const files = [];
  for (let n = 0; n < 10; n++) {
    const next = file(n);
    files.push(next);
    const { searchIndex, sources, ...documentEnvelope } = parse({ kind: "verilog", retained: n, sources: [next], context }, () => {});
    assert.equal(sources.length, files.length);
    assert.ok(sources.every(source => source.parsed.modules[0].name === "top" && !Object.hasOwn(source, "text")));
    assert.deepEqual({ documentEnvelope, searchIndex }, single(files));
  }
  assert.equal(calls, 10);
  assert.throws(() => parse({ kind: "verilog", retained: 12, sources: [file(0)], context }, () => {}), /prefix/i);
});

test("a failed index never advances the mixed-file batch prefix", () => {
  const calls = [];
  const parse = createNetlistBatchParser(text => { calls.push(text); return parseVerilog(text); });
  const send = (retained, sources, report = () => {}) => parse({ kind: "verilog", context, retained, sources }, report);
  const first = send(0, [parseNetlistSource(file(0)), file(1)]);
  const failure = new Error("index failed");
  assert.throws(() => send(2, [file(2)], step => { if (step.phase === "index") throw failure; }), error => error === failure);
  assert.throws(() => send(3, [file(3)]), /prefix/);
  const fresh = send(2, [parseNetlistSource(file(4)), file(5)]);
  assert.equal(fresh.sources[1], first.sources[1]);
  assert.deepEqual(fresh.model, single([file(0), file(1), file(4), file(5)]).documentEnvelope.model);
  assert.deepEqual(calls, [text(1), text(2), text(5)]);
});

test("a new Worker can append to a committed document without accessing old text or exposing file handles", async t => {
  const requests = [];
  const workerFactory = () => createModuleWorker(new URL("../../src/domains/netlist/parse_worker.js", import.meta.url), requests);
  const first = await importNetlistSources([file(0)], { ...context, workerFactory });
  const old = { name: file(0).name, get text() { assert.fail("previous text was accessed"); } };
  const decoded = { ...parseNetlistSource(file(1)), readFrame: assert.fail, get text() { assert.fail("IR was reparsed"); } };
  const batch = createNetlistImportBatch({ workerFactory });
  t.after(() => batch.dispose());
  const files = [old, decoded];
  const second = await batch.importSources(files, { ...context, appendFrom: first.documentEnvelope });
  const prefix = readNetlistSources(second.documentEnvelope);
  assert.ok(Object.isFrozen(prefix[0].parsed.modules[0].cells));
  assert.equal(prefix[0].parsed.modules[0].cells, second.documentEnvelope.model.modules[0].cells);
  assert.deepEqual(second, single([file(0), file(1)]));
  assert.ok(requests[1].sources.every(item => !Object.hasOwn(item, "text") && !Object.hasOwn(item, "readFrame")));
  const append = { ...context, appendFrom: second.documentEnvelope };
  await assert.rejects(batch.importSources([...files, { name: "bad.v", text: "" }], append), /No module declarations/);
  assert.equal(readNetlistSources(second.documentEnvelope), prefix);
  const third = await batch.importSources([...files, file(2)], append);
  assert.deepEqual(third, single([file(0), file(1), file(2)]));
  assert.deepEqual(requests.slice(2).map(r => [r.retained, r.sources.length]), [[2, 1], [0, 3]]);
  assert.ok(requests[3].sources.slice(0, 2).every(item => item.parsed && !Object.hasOwn(item, "text")));
  assert.equal(first.documentEnvelope.model.modules[0].name, "top");
  assert.throws(() => importNetlistSources([file(1), file(2)], { appendFrom: first.documentEnvelope }),
    { code: "netlist.invalid-prefix" });
});

test("a serial import Worker receives only changes, invalidates a same-name edit and stops after cancellation", async () => {
  let workers = 0, stops = 0;
  const requests = [];
  const batch = createNetlistImportBatch({ workerFactory() {
    workers++;
    const worker = createModuleWorker(new URL("../../src/domains/netlist/parse_worker.js", import.meta.url), requests);
    const stop = worker.terminate.bind(worker);
    worker.terminate = () => { stops++; return stop(); };
    return worker;
  } });
  const files = [file(0), file(1), file(2)];
  try {
    for (const sources of [[files[0]], files.slice(0, 2), files]) {
      const result = await batch.importSources(sources, context);
      assert.deepEqual(result, single(sources));
      assert.ok(Object.isFrozen(result.documentEnvelope.model.modules[0]));
    }
    files[1] = { ...files[1], text: text(8) };
    assert.deepEqual(await batch.importSources(files, context), single(files));
    assert.deepEqual(requests.map(r => [r.retained, r.sources.length]), [[0, 1], [1, 1], [2, 1], [1, 2]]);
    assert.equal(workers, 1);
    await assert.rejects(batch.importSources([...files, { name: "invalid.v", text: "oops" }], context),
      error => error.stack.includes("invalid.v") && /No module declarations/.test(error.message));
    assert.deepEqual(await batch.importSources(files, context), single(files));
    assert.equal(workers, 2);
    const controller = new AbortController();
    const pending = batch.importSources(files, { ...context, signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
  } finally { batch.dispose(); }
  assert.equal(workers, stops);
});
