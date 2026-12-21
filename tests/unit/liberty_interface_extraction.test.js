import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createLibertyInterfaceExtractor, extractLibertyInterfaces,
  runLibertyInterfaceExtraction } from "../../tools/extract_liberty_interfaces.mjs";
import { parseLiberty } from "../../src/parser/liberty_parser.js";
import { buildLibertyModel } from "../../src/infer/liberty_model.js";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const source = `/* comments { ; } */ library(demo) {
  cell(BUF) {
    area: 0.20412
    pg_pin(VDD) { pg_type: primary_power; }
    pin(A) { direction: input; }
    pin(X) { direction: output; function: "A";
      timing() { related_pin: "A"; cell_rise(table) { values("0.1, 0.2"); } }
    }
  }
}`;
function filter(text, chunkSize = text.length, options = {}) {
  const extractor = createLibertyInterfaceExtractor(options), output = [];
  for (let offset = 0; offset < text.length; offset += chunkSize) output.push(...extractor.feed(text.slice(offset, offset + chunkSize)));
  extractor.finish(); return output.join("");
}

test("streaming extraction preserves pin expressions and ignores omitted metadata semicolons", () => {
  assert.equal(buildLibertyModel(parseLiberty(source)).cells.BUF.pins.X.function, "A");
  const expected = filter(source);
  for (const chunkSize of [1, 2, 7, 64]) assert.equal(filter(source, chunkSize), expected);
  const model = buildLibertyModel(parseLiberty(expected));
  assert.equal(model.cells.BUF.pins.X.function, "A");
  assert.equal(model.cells.BUF.pins.X.direction, "output");
  assert.equal(model.cells.BUF.powerPins.VDD.type, "primary_power");
  assert.doesNotMatch(expected, /area|timing|cell_rise|values/);
});

test("state groups, bus types and escaped multiline expressions retain their original text", () => {
  const expression = '"A \\\n & B"';
  const table = '"0 - : - : 0,\\\n1 - : - : 1"';
  const text = `library(test) { type(word) { base_type: array; data_type: bit; bit_from: 1; bit_to: 0; bit_width: 2; }
    cell(state) { clock_gating_integrated_cell: latch_posedge;
      ff(IQ,IQN) { clocked_on: "CLK"; next_state: ${expression}; clear: "!RESET"; clear_preset_var1: L; }
      statetable("A B", "IQ") { table: ${table}; }
      memory() { address_width: 2; custom_group() { custom_data: "a;{b}"; } }
      bus(D) { bus_type: word; direction: input; }
      pin(CLK) { direction: input; clock: true; clock_gate_clock_pin: true; }
      pin(X) { direction: output; function: ${expression}; three_state: "!EN"; }
      test_cell() { ff(TEST,TESTN) { clocked_on: "TESTCLK"; next_state: "TESTDATA"; } }
    }
  }`;
  const output = filter(text, 1);
  assert.ok(output.includes(`next_state: ${expression};`));
  assert.ok(output.includes(`function: ${expression};`));
  assert.ok(output.includes(`table: ${table};`));
  for (const token of ["statetable", "memory", "custom_data", "clear_preset_var1", "bus_type", "clock_gate_clock_pin"])
    assert.ok(output.includes(token), token);
  assert.equal(filter(text, 17), output);
  assert.doesNotThrow(() => parseLiberty(output));
  assert.doesNotMatch(output, /test_cell|TESTCLK|TESTDATA/);
});

test("large skipped tables stay bounded while retained expressions and malformed groups fail", () => {
  const large = source.replace('values("0.1, 0.2")', `values("${"1,".repeat(4096)}")`);
  assert.equal(filter(large, 31, { maxStatement: 128 }), filter(source));
  assert.throws(() => filter('library(x) { cell(b) { pin(Y) { function: "A" } } }'), /Missing semicolon/);
  assert.throws(() => filter('library(x) { cell(b) { pin(Y) { function: "A'), /Unterminated/);
  assert.throws(() => filter("library(x) { cell(b) {", 1), /Unclosed/);
  assert.throws(() => filter(source, 3, { maxDepth: 2 }), /maxDepth/);
  assert.throws(() => filter(source, 3, { maxStatement: 8 }), /maxStatement/);
  assert.throws(() => filter('library(x) { include_file("missing.lib"); }', 1), /self-contained library/);
});

test("file extraction records original, expanded and interface hashes and validates before publishing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ngb-liberty-interface-"));
  try {
    const input = join(directory, "input.lib.gz"), output = join(directory, "interface.lib"), compressed = gzipSync(source);
    await writeFile(input, compressed);
    const metadata = await extractLibertyInterfaces(input, output);
    const emitted = await readFile(output);
    assert.equal(metadata.originalSha256, hash(compressed));
    assert.equal(metadata.expandedSha256, hash(source));
    assert.equal(metadata.interfaceSha256, hash(emitted));
    assert.equal(metadata.cells, 1);
    assert.deepEqual(JSON.parse(await readFile(`${output}.json`, "utf8")), metadata);
    await assert.rejects(extractLibertyInterfaces(input, output, { maxOutputBytes: 20 }), /maxOutputBytes/);
    assert.deepEqual(await readFile(output), emitted);
    assert.equal((await readdir(directory)).some((name) => name.includes(".part-")), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("CLI failure preserves the original exception, bounded diagnostic fields and an existing output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ngb-liberty-interface-error-"));
  try {
    const input = join(directory, "bad.lib"), output = join(directory, "interface.lib");
    await writeFile(input, 'library(bad) { cell(b) { pin(Y) { function: "A" } } }');
    await writeFile(output, "previous interface");
    let original;
    const result = await runLibertyInterfaceExtraction([input, output], { logProcess(_level, _phase, _message, details) {
      original = details.error; throw new Error("sink unavailable");
    } });
    assert.equal(result.exitCode, 1);
    const { details } = result.output.diagnostic;
    assert.equal(details.operation, "liberty.interfaces.extract");
    assert.equal(details.code, "liberty.interface-extraction-failed");
    assert.equal(details.fileName, input);
    assert.equal(details.error.message, original.message);
    assert.match(details.error.stack, /createLibertyInterfaceExtractor|normal/);
    assert.equal(await readFile(output, "utf8"), "previous interface");
    assert.doesNotThrow(() => JSON.stringify(result));
    assert.equal((await readdir(directory)).some((name) => name.includes(".part-")), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
