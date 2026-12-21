import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { readLibertySource } from "../../src/domains/netlist/liberty_source.js";
import { createLibertyLibraryService } from "../../src/domains/netlist/liberty_import.js";
import { runCooperativeTask } from "../../src/application/cooperative_task.js";
import { LIBERTY_LIMITS } from "../../src/contracts/liberty.js";
import { createRemoteInputSource } from "../../src/app/remote_input_source.js";
import { createRemoteFileImport } from "../../src/app/remote_file_import.js";
import { createImportRequests } from "../../src/application/import_requests.js";
import { createLibertyController } from "../../src/ui/liberty_controller.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { createQuickInputController } from "../../src/ui/quick_input_controller.js";
import { detectQuickInputKind } from "../../src/app/quickInput.js";

const text = `library(test) { /* 中文 split UTF-8 */ cell(BUF) {
 pin(A) { direction:input; } pin(Y) { direction:output; function:"A";
 timing() { cell_rise(t) { values("${"0.1,".repeat(1024)}"); } } }
} }`;
const encode = value => new TextEncoder().encode(value);
function source(bytes, chunkSize = 31, compressed = false) {
  return { size:bytes.length, compressed, async *open(signal) {
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      signal?.throwIfAborted(); yield bytes.subarray(offset, offset + chunkSize);
    }
  } };
}
const execute = (iterator, options) => runCooperativeTask(iterator, { ...options, yieldControl:async () => {} });
const service = () => createLibertyLibraryService({ execute });

test("browser and all ngb hosts share the same source capacity", () => {
  const catalogue = JSON.parse(readFileSync(new URL("../../src/contracts/workbench_commands.json", import.meta.url)));
  assert.equal(catalogue.inputTransfer.maxBytes, LIBERTY_LIMITS.maxSourceBytes);
  assert.equal(catalogue.inputTransfer.chunkBytes, 1024 * 1024);
});

test("large source extracts bounded interfaces identically across UTF-8 and token chunk boundaries", async () => {
  const limits = { ...LIBERTY_LIMITS, maxBytes:512 };
  let expected;
  for (const chunkSize of [1, 7, 65536]) {
    const result = await readLibertySource(source(encode(text), chunkSize), { name:"large.lib", limits });
    assert.equal(result.extracted, true);
    assert.ok(result.retainedBytes < 512);
    assert.doesNotMatch(result.text, /timing|values/);
    assert.match(result.text, /function:"A"/);
    expected ??= result.text;
    assert.equal(result.text, expected);
    assert.equal(result.rawBytes, encode(text).length);
  }
});

test("small files preserve original text while gzip extracts and preserves function/provenance", async () => {
  const small = await readLibertySource(source(encode(text), 7));
  assert.equal(small.text, text);
  assert.equal(small.extracted, false);
  const library = service();
  const result = await library.importText(undefined, { name:"cells.lib.gz", source:source(gzipSync(text), 17, true) });
  assert.equal(result.cellCount, 1);
  assert.equal(result.cells.BUF.pins.Y.function, "A");
  assert.equal(result.cells.BUF.logic.kind, "buf");
  assert.equal(result.sourceProjection.fileName, "cells.lib.gz");
  assert.equal(result.sourceProjection.expandedBytes, encode(text).length);
  assert.equal(result.sourceName, "cells.lib.gz [interface]");
  assert.ok(Object.isFrozen(result.sourceProjection));
});

test("raw, expanded and interface limits, truncated input and gzip corruption reject atomically", async () => {
  const library = service(), old = await library.importText("library(old){}", { name:"old.lib" });
  const truncated = source(encode("library(new){}")); truncated.size++;
  await assert.rejects(library.importText(undefined, { source:truncated }), { code:"liberty.source-truncated" });
  assert.equal(library.read(), old);
  await assert.rejects(readLibertySource({ size:LIBERTY_LIMITS.maxSourceBytes + 1, open() { assert.fail("must not open"); } }), { code:"liberty.source-limit" });
  await assert.rejects(readLibertySource(source(gzipSync(text), 17, true), {
    limits:{...LIBERTY_LIMITS, maxSourceBytes:1024}
  }), {code:"liberty.source-limit"});
  await assert.rejects(readLibertySource(source(encode('library(t){cell(A){pin(Y){direction:output;function:"A";}}}')), {
    limits:{...LIBERTY_LIMITS, maxBytes:16}
  }), {code:"liberty.interface-limit"});
  await assert.rejects(library.importText(undefined, { source:source(encode("corrupt gzip"), 4, true) }));
  assert.equal(library.read(), old);
});

test("unavailable gzip support rejects before opening a source or invoking its cleanup", async () => {
  const saved = globalThis.DecompressionStream;
  globalThis.DecompressionStream = undefined;
  try {
    await assert.rejects(readLibertySource({size:1,compressed:true,open() {
      assert.fail("unsupported compression must not open the source");
    }}), {code:"liberty.gzip-unavailable"});
  } finally { globalThis.DecompressionStream = saved; }
});

test("cancelling a pending stream releases its reader and cannot replace a newer snapshot", async () => {
  const library = service();
  await library.importText("library(old){}");
  let opened, cancelled = false;
  const started = new Promise(resolve => { opened = resolve; });
  const pending = library.importText(undefined, { source:{ size:50, open() {
    opened(); return new ReadableStream({ cancel() { cancelled = true; } });
  } } });
  await started;
  const current = library.importText("library(new){}", { name:"new.lib" });
  await assert.rejects(pending, { name:"AbortError" });
  const newest = await current;
  assert.equal(library.read(), newest);
  assert.equal(newest.sourceName, "new.lib");
  assert.equal(cancelled, true);
});

test("remote descriptors load through the real Liberty service with request-scoped bounded reads", async () => {
  const bytes = gzipSync(text), chunkBytes = 17, calls = [], library = service();
  const run = createRemoteFileImport({
    context:() => ({mode:"Single"}), graphs:{}, importRequests:createImportRequests(), priority:() => 0,
    logFile() { assert.fail("successful read should not log failure"); },
    readChunk:async (request, signal) => {
      assert.equal(signal.aborted, false); calls.push(request);
      const end = Math.min(request.offset + chunkBytes, bytes.length);
      return {offset:request.offset, data:bytes.subarray(request.offset, end).toString("base64"), eof:end === bytes.length};
    },
    loadText:async (input, options) => { await library.importText(input, {...options, name:options.label}); return "liberty"; }
  });
  const result = await run({id:"job-1", name:"liberty load", opts:{}, files:[{
    name:"cells.lib.gz", source:{id:"source-1", size:bytes.length, chunkBytes}
  }]});
  assert.equal(result.files[0].status, "committed");
  assert.equal(library.read().cells.BUF.pins.Y.function, "A");
  assert.ok(calls.length > 1);
  assert.ok(calls.every((call, index) => call.id === "job-1" && call.inputId === "source-1" && call.offset === index * chunkBytes));
});

test("remote source rejects wrong offsets, short data and stale failures without masking the original exception", async () => {
  const file = {name:"cells.lib", source:{id:"s", size:4, chunkBytes:4}};
  for (const reply of [{offset:1,data:"YWJjZA==",eof:true}, {offset:0,data:"YQ==",eof:true}, {offset:0,data:"YWJjZA==",eof:false}]) {
    const input = createRemoteInputSource(file, "job", async () => reply);
    await assert.rejects(readLibertySource(input), {code:"INVALID_INPUT_CHUNK"});
  }
  const original = Object.assign(new Error("changed while reading", {cause:new Error("file stat changed")}), {code:"FILE_CHANGED"});
  await assert.rejects(readLibertySource(createRemoteInputSource(file, "job", async () => { throw original; })), error => error === original);
});

test("remote byte chunks preserve every binary value across chunk boundaries", async () => {
  const expected = Buffer.from(Array.from({ length: 65539 }, (_, index) => index % 256));
  const chunkBytes = 65536, offsets = [];
  const input = createRemoteInputSource({name:"binary.lib.gz", source:{id:"binary", size:expected.length, chunkBytes}}, "binary-job", async ({offset}) => {
    offsets.push(offset);
    const end = Math.min(offset + chunkBytes, expected.length);
    return {offset, data:expected.subarray(offset, end).toString("base64"), eof:end === expected.length};
  });
  const chunks = [];
  for await (const chunk of input.open()) chunks.push(chunk);
  assert.deepEqual(offsets, [0, chunkBytes]);
  assert.deepEqual(Buffer.concat(chunks), expected);
});

function target() { return { addEventListener() {}, disabled:false }; }
test("stream read failure logs original cause and request in details/JSONL, retains old library and tolerates a broken sink", async () => {
  const library = service(), old = await library.importText("library(old){}");
  const log = createProcessLog(), original = Object.assign(new Error("file changed", {cause:new Error("identity mismatch")}), {code:"FILE_CHANGED"});
  let brokenSink = false;
  const controller = createLibertyController({
    elements:{summary:{},diagnostics:{},cancelButton:target(),clearButton:target()},
    read:library.read, importText:library.importText, clear:library.clear, cancel:library.cancel,
    refresh:async () => {}, setStatus() {},
    logProcess:(level,phase,message,details) => {
      if (brokenSink) throw new Error("sink failed");
      log.append({level,phase,message,details});
    }
  });
  const options = {label:"large.lib",requestId:"job-failed",source:{size:4,open() {throw original;}}};
  await assert.rejects(controller.load(undefined, options), error => error === original);
  assert.equal(library.read(), old);
  const entry = JSON.parse(log.toJsonLines());
  assert.equal(entry.details.operation, "liberty");
  assert.equal(entry.details.code, "FILE_CHANGED");
  assert.equal(entry.details.requestId, "job-failed");
  assert.equal(entry.details.result, "previous-library-retained");
  assert.equal(entry.details.error.stack, original.stack);
  assert.equal(entry.details.error.cause.message, "identity mismatch");
  brokenSink = true;
  await assert.rejects(controller.load(undefined, options), error => error === original);
  assert.equal(library.read(), old);
  assert.equal(await controller.load("library(new){}", {name:"new.lib"}), "liberty");
  assert.equal(library.read().sourceName, "new.lib");
});

test("malformed skipped Liberty syntax retains the previous library and logs extraction location once", async () => {
  const library = service(), old = await library.importText("library(old){}"), log = createProcessLog();
  const controller = createLibertyController({
    elements:{summary:{},diagnostics:{},cancelButton:target(),clearButton:target()},
    read:library.read,importText:library.importText,clear:library.clear,cancel:library.cancel,
    refresh:async () => { assert.fail("invalid extraction cannot refresh the workspace"); },setStatus() {},
    logProcess:(level,phase,message,details) => log.append({level,phase,message,details})
  });
  const broken = gzipSync('library(t){\n wire_load(w){\n  fanout_length(1,0)\n  fanout_length(2,0\n }\n}');
  await assert.rejects(controller.load(undefined, {label:"broken.lib.gz",requestId:"bad-extraction",source:source(broken, 7, true),
    diagnosticContext:{documentId:"old-document",view:"Single"}}), {code:"liberty.interface-extraction-failed"});
  assert.equal(library.read(), old);
  const entry = JSON.parse(log.toJsonLines());
  assert.equal(entry.details.code, "liberty.interface-extraction-failed");
  assert.equal(entry.details.operation, "liberty");
  assert.equal(entry.details.requestId, "bad-extraction");
  assert.equal(entry.details.documentId, "old-document");
  assert.equal(entry.details.result, "previous-library-retained");
  assert.match(entry.details.error.message, /broken\.lib\.gz:5:2: Unclosed statement arguments/);
  assert.equal(entry.details.error.line, 5);
  assert.equal(entry.details.error.column, 2);
  assert.ok(entry.details.error.stack);
});

test("direct and gzip imports reject a missing interface separator at the same original location", async () => {
  const library = service(), old = await library.importText("library(old){}");
  const invalid = 'library(t){cell(B){pin(Y){direction:output\r\n/*🙂*/ function:"A";}}}';
  for (const compressed of [false, true]) {
    const file = compressed ? gzipSync(invalid) : encode(invalid);
    const code = compressed ? "liberty.interface-extraction-failed" : "liberty.syntax-error";
    await assert.rejects(library.importText(undefined, { source:source(file, 1, compressed) }),
      { code, line:2, column:16, message:/Missing semicolon/ });
    assert.equal(library.read(), old);
  }
});

test("native file selection streams Liberty without calling whole-file text and accepts .lib.gz", async () => {
  const library = service(), file = new File([gzipSync(text)], "cells.lib.gz");
  file.text = () => { throw new Error("whole-file read is forbidden"); };
  assert.equal(detectQuickInputKind("", {name:file.name}), "liberty");
  const quick = createQuickInputController({elements:{textInput:{...target(),value:""}},windowTarget:{addEventListener(){}},
    importRequests:createImportRequests(),setStatus() {},
    loadText:async (input, options) => { await library.importText(input, {...options,name:options.label}); }
  });
  await quick.loadFiles([file]);
  assert.equal(library.read().cells.BUF.pins.Y.function, "A");
});
