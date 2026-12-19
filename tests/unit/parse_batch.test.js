import assert from "node:assert/strict";
import test from "node:test";
import { createModuleWorker } from "../helpers/module_worker.js";
import { createNetlistImportBatch, importNetlistSources } from "../../src/domains/netlist/parse_runtime.js";
import { createNetlistBatchParser } from "../../src/domains/netlist/parse_request.js";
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
    const { searchIndex, ...documentEnvelope } = parse({ kind: "verilog", retained: n, sources: [next], context }, () => {});
    assert.deepEqual({ documentEnvelope, searchIndex }, single(files));
  }
  assert.equal(calls, 10);
  assert.throws(() => parse({ kind: "verilog", retained: 12, sources: [file(0)], context }, () => {}), /prefix/i);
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
