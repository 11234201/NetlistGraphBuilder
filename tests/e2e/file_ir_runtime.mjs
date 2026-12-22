import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { isAbsolute } from "node:path";
import { statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createFileIrReader } from "../../src/foundation/file_ir_frames.js";
import { assertEquivalentInput, parseBrowserInput, serverInputSamples } from "../support/server_input_baseline.js";
import { createLibertyLibraryService } from "../../src/domains/netlist/liberty_import.js";
import { runCooperativeTask } from "../../src/application/cooperative_task.js";
import { CELL_CONFIG_GATE_KINDS } from "../../src/infer/cellConfig.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createSourceIdentity } from "../../src/persistence/source_identity.js";

const binary = process.env.NGB_FILE_IR_RUNTIME;
assert.ok(binary && isAbsolute(binary), "Set NGB_FILE_IR_RUNTIME to the executable under test");
const options = { windowsHide: true, env: { PATH: "/no-system-runtime", SystemRoot: process.env.SystemRoot },
  encoding: "utf8", timeout: 20000, maxBuffer: 8 * 1024 ** 2 };
const version = spawnSync(binary, ["--version"], options);
assert.ifError(version.error);
assert.equal(version.status, 0);
assert.equal(version.stdout.trim(), "ngb-file-ir/2");
const licenses = spawnSync(binary, ["--licenses"], options);
assert.equal(licenses.status, 0);
assert.match(licenses.stdout, /QUICKJS-NG-LICENSE/);
assert.match(licenses.stdout, /ZLIB-LICENSE/);
const id = "test";
function header(kind, name, size, compressed, target) {
  return Buffer.from(JSON.stringify({ version: 1, id, kind, name, size, compressed, target }) + "\n");
}
function check({ kind, name, text }, { data = Buffer.from(text), size = data.length,
  compressed = false, failure = false, target } = {}) {
  const input = Buffer.concat([header(kind, name, size, compressed, target), data]);
  const result = spawnSync(binary, [], { ...options, input });
  assert.ifError(result.error);
  assert.equal(result.status, failure ? 1 : 0, result.stderr + result.stdout.slice(-600));
  const packets = result.stdout.trim().split("\n").map(JSON.parse);
  if (failure) {
    const errors = packets.filter(p => p.error);
    assert.equal(errors.length, 1);
    assert.ok(!packets.some(p => p.frame));
    assert.ok(errors[0].error.code && errors[0].error.stack);
    return errors[0].error;
  }
  const read = createFileIrReader({ id, kind });
  let value;
  for (const packet of packets) {
    if (packet.progress) continue;
    value = read(packet.frame);
  }
  assert.ok(value);
  if (["netlist","aig","level"].includes(kind)) {
    const original = new TextDecoder().decode(data);
    assert.deepEqual(value.identity, createSourceIdentity(name, original));
    assert.equal(value.name, name);
    assert.equal(value.size, original.length);
    return value.parsed;
  }
  return value;
}
const samples = serverInputSamples();
for (const sample of samples) {
  const expected = await parseBrowserInput(sample);
  assertEquivalentInput(check(sample), expected);
  console.log("PASS", sample.kind, sample.name);
}

for (const sample of samples.filter(s => s.kind !== "cell-config")) {
  const result = check({...sample, kind:"auto"});
  assert.equal(result.kind, sample.kind);
  const structured = ["aig","netlist","level"].includes(sample.kind);
  if (structured) assert.deepEqual(result.model.identity, createSourceIdentity(sample.name, sample.text));
  assertEquivalentInput(structured ? result.model.parsed : result.model, await parseBrowserInput(sample));
  assert.ok(!JSON.stringify(result).includes("discard-me"));
}
const cells = Object.fromEntries(CELL_CONFIG_GATE_KINDS.map((gateKind,i) => ["C"+i, {gateKind,pins:{}}]));
const config = {kind:"cell-config", name:"cells.json", text:JSON.stringify({kind:"netlist-cell-config",version:1,cells})};
assertEquivalentInput(check(config), await parseBrowserInput(config));
const badConfig = check({kind:"cell-config", name:"bad.json", text:"PRIVATE_CONFIG_SOURCE"}, {failure:true});
assert.ok(!JSON.stringify(badConfig).includes("PRIVATE_CONFIG_SOURCE"));
assert.ok(badConfig.line && badConfig.column);
const design = samples.find(s => s.kind === "netlist");
assert.equal(check(design, {target:{module:"missing"}, failure:true}).code, "startup.module-not-found");
assert.equal(check(design, {target:{module:"top",focus:"missing"}, failure:true}).code, "startup.focus-not-found");
assertEquivalentInput(check(design, {target:{module:"top"}}), await parseBrowserInput(design));
const library = samples.find(s => s.kind === "liberty");
// Source parsing must precede workspace-specific name disambiguation.
const duplicate = { kind: "netlist", name: "same.v", text: "module foo(); endmodule module foo(); endmodule" };
assertEquivalentInput(check(duplicate), parseVerilog(duplicate.text));
assert.deepEqual((await parseBrowserInput(duplicate)).modules.map(m => m.name), ["foo #1", "foo #2"]);
for (const invalid of [[0xe2, 0x80], [0xed, 0xa0, 0x80], [0xf0, 0x80, 0xff], [0xf4, 0x90, 0x80, 0x80]]) {
  const data = Buffer.concat([Buffer.from('library(t){cell("'), Buffer.from(invalid), Buffer.from('") {}}')]);
  assertEquivalentInput(check(library, { data }), await parseBrowserInput({ ...library, text: new TextDecoder().decode(data) }));
}
const name = "跨块.lib.gz";
const prefix = "/*" + " ".repeat(65533) + "跨块😀*/";
const text = prefix + library.text.replace("ODD", "单元");
const data = gzipSync(text, { level: 0 });
assert.ok(data.length > 65536);
const expected = await createLibertyLibraryService({ execute: runCooperativeTask }).importText(null,
  { name, source: { size: data.length, compressed: true, async *open() { yield data; } } });
assertEquivalentInput(check({ kind: "liberty", name }, { data, compressed: true }), expected);
assertEquivalentInput(check({ ...library, text }), await parseBrowserInput({ ...library, text }));
const syntax = check({ ...library, text: "library(bad) {\n " }, { failure: true });
assert.equal(syntax.code, "liberty.syntax-error");
assert.ok(syntax.line && syntax.column && /liberty/.test(syntax.stack));
for (const broken of [data.subarray(0, -1), Buffer.concat([data, Buffer.alloc(1)]),
  Buffer.concat([gzipSync(""), data]), Buffer.concat([data, gzipSync("/*extra*/")])]) {
  check(library, { data: broken, compressed: true, failure: true });
}
for (const size of [1, data.length + 1, 16 * 1024 ** 3 + 1]) check(library, { size, failure: true });
check({ ...library, name: "../untrusted" }, { failure: true });
check({ ...library, kind: "unknown" }, { failure: true });
console.log("PASS gzip, UTF-8 split across input blocks, syntax diagnostics, limits and malformed input");

// Force termination with a pending read. Reap it before starting a new job.
const child = spawn(binary, [], options);
const closed = once(child, "close");
child.stdin.on("error", error => { if (error.code !== "EPIPE") throw error; });
child.stdin.write(header("liberty", "cancel.lib", 1 << 20, false));
if (!child.stdin.write(Buffer.alloc(65536, 32))) await once(child.stdin, "drain");
assert.ok(child.kill());
const [code, signal] = await closed;
assert.ok(signal || code !== 0);
assertEquivalentInput(check(library), await parseBrowserInput(library));
console.log(JSON.stringify({ platform: process.platform, version: version.stdout.trim(),
  bytes: statSync(binary).size, samples: samples.length, childReaped: true }));
