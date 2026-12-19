import assert from "node:assert/strict";
import test from "node:test";
import { createModuleWorker } from "../helpers/module_worker.js";
import { importTimingText, parseGoldenInput, parseJsonAttachmentFile } from "../../src/domains/netlist/parse_runtime.js";
import { jsonErrorLocation } from "../../src/foundation/json_error_location.js";
import { detectQuickInputKind } from "../../src/app/quickInput.js";
import { createProcessLog } from "../../src/app/processLog.js";

const script = new URL("../../src/domains/netlist/parse_worker.js", import.meta.url);
const workerFactory = () => createModuleWorker(script);
const file = (text, name = "input.json") => Object.assign(new Blob([text]), { name });
const timing = JSON.stringify({ metadata: "x".repeat(1024 * 1024), modules: {
  top: { points: { "u/Y": [1, 2, 1] } }
} });

test("clipboard probes ignore unrelated objects but preserve sanitized errors for broken attachments", async () => {
  const parse = text => parseJsonAttachmentFile(file(text), { workerFactory, clipboard:true });
  assert.equal((await parse(timing)).prepared.summary.recordCount, 1);
  assert.equal((await parse('{"kind":"netlist-layout-golden","version":1,"moduleName":"m","nodes":[{"id":"x","x":2,"y":1}]}')).kind, "golden");
  for (const source of ['{"unrelated":123}', '{"x":{"points":{}}}', '{"oops":', '{"kind":"netlist-cell-config"}']) {
    assert.deepEqual(await parse(source), { kind:"unrelated" });
  }
  await assert.rejects(parse('{"points":\n}'), error => error.line === 2 && /json_error_location/.test(error.stack));
  await assert.rejects(parse('{"kind":"netlist-layout-golden"}'), /Unsupported Golden/);
});

test("one automatic JSON parse passes a normalized Timing dataset to the caller", async () => {
  const phases = [];
  const result = await parseJsonAttachmentFile(file(timing), { workerFactory, onProgress: p => phases.push(p.phase) });
  assert.deepEqual(phases, ["read", "parse", "parse"]);
  assert.equal(result.kind, "timing");
  assert.deepEqual(result.prepared, importTimingText(timing, { name: "input.json", workerFactory: null }));
  assert.ok(Object.isFrozen(result.prepared.timing.records[0]));
  assert.equal(Object.getPrototypeOf(result.prepared.timing.scopes), null);
});

test("Golden JSON keeps legacy overrides editable and only uses root fields to distinguish attachments", async () => {
  for (const version of [1, 5]) {
    const input = file(JSON.stringify({ metadata: { points: {} }, version, modules: {}, moduleName: "top",
      kind: "netlist-layout-golden", nodes: [{ id: "cell:u", x: 2, y: 3 }] }));
    const { kind, prepared } = await parseJsonAttachmentFile(input, { workerFactory });
    assert.equal(kind, "golden");
    assert.deepEqual(prepared.nodePositions.get("cell:u"), { x: 2, y: 3 });
    prepared.nodePositions.set("cell:x", { x: 12, y: 34 });
  }
  const classify = text => parseJsonAttachmentFile(file(text), { workerFactory, classifyOnly: true });
  assert.deepEqual(await classify(timing), { kind: "timing" });
  assert.deepEqual(await classify('{"metadata":{"points":{}}}'), { kind: "golden" });
  assert.deepEqual(await classify('{"kind":"netlist-cell-config","modules":{}}'), { kind: "golden" });
  await assert.rejects(parseJsonAttachmentFile(file(JSON.stringify('{"points":{}}')), { workerFactory }), /Not a Netlist/);
});

test("path-only reports select Timing consistently for batch classification and direct JSON imports", async () => {
  const paths = [{ starts: ["a"], ends: ["y"] }];
  const source = JSON.stringify({ paths });
  assert.equal(detectQuickInputKind(source), "timing");
  for (const value of [{ metadata: { paths } }, { paths: {} }, { kind: "netlist-layout-golden", paths }]) {
    assert.equal(detectQuickInputKind(JSON.stringify(value)), "golden");
  }
  for (const factory of [null, workerFactory]) {
    const options = { workerFactory: factory };
    assert.deepEqual(await parseJsonAttachmentFile(file(source), { ...options, classifyOnly: true }), { kind: "timing" });
    const result = await parseJsonAttachmentFile(file(source), options);
    assert.equal(result.kind, "timing");
    assert.equal(result.prepared.summary.pathCount, 1);
    assert.deepEqual(result.prepared, await importTimingText(source, { ...options, name: "input.json" }));
  }
});

test("inline and worker JSON diagnostics keep the native location without echoing text in status, causes or logs", async () => {
  const source = '\r\n{"private":}';
  const log = createProcessLog();
  for (const factory of [null, workerFactory]) {
    const options = { workerFactory: factory };
    for (const run of [() => parseJsonAttachmentFile(file(source), options),
      () => parseGoldenInput(source, options), () => importTimingText(source, options)]) {
      await assert.rejects(async () => run(), error => {
        const native = error.cause || error;
        assert.equal(native.name, "SyntaxError");
        assert.deepEqual([native.line, native.column], [2, 12]);
        assert.match(native.stack, /JSON.parse/);
        log.append({ level: "error", phase: "import", message: error.message, details: { error } });
        return true;
      });
    }
  }
  assert.equal(log.size, 6);
  assert.doesNotMatch(log.toJsonLines(), /private/);
  assert.throws(() => detectQuickInputKind(source), { name: "SyntaxError", line: 2, column: 12,
    message: "Invalid JSON at line 2 column 12" });
});

test("JSON locations use the original source while worker diagnostics omit its body", async () => {
  const source = '  \r\n{"sensitive": }';
  assert.deepEqual(jsonErrorLocation(new SyntaxError("Unexpected token at position 18"), source),
    { line: 2, column: 15 });
  const quoted = new SyntaxError(`Unexpected token '}', "line 40 column 90 position 99999" is not valid JSON`);
  assert.deepEqual(jsonErrorLocation(quoted, source), { line: 2, column: 15 });
  assert.deepEqual(jsonErrorLocation(new SyntaxError("Unexpected token at position 99999"), source),
    { line: 2, column: 16 });
  await assert.rejects(parseJsonAttachmentFile(file(source), { workerFactory }), error => {
    assert.equal(error.name, "SyntaxError");
    assert.equal(error.workerPhase, "parse");
    assert.equal(error.line, 2);
    assert.equal(error.column, 15);
    assert.match(error.stack, /parse_request/);
    assert.doesNotMatch(error.stack + error.message, /sensitive/);
    return true;
  });
});

test("cancelling JSON recognition stops its Worker and malformed replies cannot bypass candidate validation", async () => {
  const ticket = new AbortController();
  let terminated = 0;
  const pending = parseJsonAttachmentFile(file(timing), { signal: ticket.signal,
    workerFactory: () => ({ postMessage() {}, terminate() { terminated++; } }) });
  ticket.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(terminated, 1);
  for (const result of [{ kind: "other" }, { kind: "timing" }, { kind: "golden", prepared: {} }]) {
    const workerFactory = () => ({ postMessage({ id }) { this.onmessage({ data: { id, result } }); }, terminate() {} });
    await assert.rejects(parseJsonAttachmentFile(file("{}"), { workerFactory }), { code: "netlist.invalid-import-reply" });
  }
});
