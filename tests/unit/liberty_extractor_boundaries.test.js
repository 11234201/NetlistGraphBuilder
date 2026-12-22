import assert from "node:assert/strict";
import test from "node:test";
import { createLibertyInterfaceExtractor } from "../../src/parser/liberty_interface_extractor.js";
import { parseLiberty } from "../../src/parser/liberty_parser.js";

function extract(text, size = text.length) {
  const reader = createLibertyInterfaceExtractor({name:"boundary.lib"}), output = [];
  for (let offset = 0; offset < text.length; offset += size) output.push(...reader.feed(text.slice(offset, offset + size)));
  reader.finish();
  return output.join("");
}
function structure(value) {
  if (Array.isArray(value)) return value.map(structure);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !["span", "sourceName", "sizeBytes"].includes(key)).map(([key, item]) => [key, structure(item)]));
  return value;
}

test("discarded quoted rows preserve escapes, UTF-16 location and the following interface", () => {
  const row = "0.12,".repeat(3000) + 'a\\"b\\\\c\n中文😀';
  const prefix = 'library(t){cell(C){pin(A){direction:input;timing(){values("' + row;
  const text = prefix + '");}}pin(Y){direction:output;function:"A";}}}';
  const expected = extract(text, 1);
  assert.doesNotMatch(expected, /0\.12|中文/);
  assert.match(expected, /function:"A"/);
  for (const size of [3, 257, 15063, text.length]) {
    assert.equal(extract(text, size), expected);
    assert.throws(() => extract(prefix, size), { code: "liberty.interface-extraction-failed",
      line: 2, column: "中文😀".length + 1 });
  }
});

test("standalone LF and CRLF continuations preserve cells and pins at every chunk boundary", () => {
  const text = 'library(test) {\\\n cell(BUF) {\\\r\n pin(A) {\\\n direction:input;} pin(Y) { direction:output; \\\r\n function:"A";} } }';
  const expected = structure(parseLiberty(text));
  assert.equal(expected.libraries[0].groups[0].args[0], "BUF");
  for (const size of [1, 2, 3, 7, text.length])
    assert.deepEqual(structure(parseLiberty(extract(text, size))), expected);
});

test("continuations at every token gap preserve headers, arguments, values and completed calls", () => {
  const tokens = ['library','(','t',')','{','cell','(','BUF',')','{','pin','(','A',')','{','direction',':','input',';','}',
    'bundle','(','OUT',')','{','members','(','Y',')',';','pin','(','Y',')','{','direction',':','output',';','function',':','"A"',';','}','}','}','}'];
  const expected = structure(parseLiberty(tokens.join(" ")));
  for (const newline of ["\n", "\r\n"]) for (let gap = 0; gap <= tokens.length; gap++) {
    const text = [...tokens.slice(0, gap), "\\" + newline, ...tokens.slice(gap)].join(" ");
    assert.deepEqual(structure(parseLiberty(text)), expected);
    for (const size of [1, 7, text.length])
      assert.deepEqual(structure(parseLiberty(extract(text, size))), expected, `gap ${gap}, chunk ${size}`);
  }
});

test("streamed extraction keeps the existing reader's supported syntax and skips the same unsupported groups", () => {
  const text = `library(first) {
    type(word) { base_type:array; data_type:bit; bit_width:2; bit_from:1; bit_to:0; downto:true; }
    bus_naming_style:"%s[%d]";
    cell(seq) { pin(CLK) {direction:input; clock:true;} pin(D) {direction:input;}
      pin(Q) {direction:output; function:"IQ";} pg_pin(VDD) {pg_type:primary_power;}
      ff(IQ, IQN) {clocked_on:"CLK"; next_state:"D"; clear:"!RST";}
      statetable("D", "IQ") { table:"0 : - : 0,\\\n 1 : - : 1"; }
      memory() { address_width:2; custom_group() {text:"braces { } and ; and \\\"quote\\\"";} }
      test_cell() {pin(HIDDEN) {direction:output; function:"0";}}
    }
    cell(latch) {latch(IQ, IQN) {enable:"EN"; data_in:"D";} bus(DATA) {bus_type:word; direction:input;}
      bundle(OUT) {members(Y, Z); pin(Y) {direction:output; function:"A \\\n & B"; three_state:"!EN";} }
      timing() {values("123, /* not a comment */ { ; \\\" ");}
    }
  } library(second) { cell(extra) { pin(Y) { direction:output; function:"0"; } } }`;
  const expected = structure(parseLiberty(text));
  for (const size of [1, 2, 7, 31, 65536])
    assert.deepEqual(structure(parseLiberty(extract(text, size))), expected);
});

test("discarded calls can end at a newline without breaking multiline group headers", () => {
  const cell = 'cell(BUF) { pin(A) { direction:input; } pin(Y) { direction:output; function:"A"; } }';
  const expected = extract(`library(t) { ${cell} }`);
  const text = `library(t) {
    wire_load("ZeroWireload")
    /* group body follows */ {
      resistance : 0.00001 ;
      fanout_length(1,0.0000)
      fanout_length(2,0.0000) // no semicolon
      fanout_length(3,
        0.0000)
    }
    timing()
    {
      cell_rise(table)
      { values("1,2")
        ; }
    }
    ${cell}
  }`;
  for (const input of [text, text.replaceAll("\n", "\r\n")]) {
    for (const size of [1, 2, 7, input.length]) assert.equal(extract(input, size), expected);
  }
});

test("only unescaped line breaks after discarded calls can replace a semicolon", () => {
  const calls = gap => `library(t){wire_load(w){fanout_length(1,0)${gap}fanout_length(2,0);}}`;
  const retained = 'library(t){cell(C){bundle(B){members(A,B)\n pin(A){direction:input;}}}}';
  for (const input of [calls(" "), calls("\\\n"), calls("\\\r\n"), retained]) {
    for (const size of [1, 7, input.length]) assert.throws(() => extract(input, size), {
      code: "liberty.interface-extraction-failed", message: /Expected '\{' or ';' after arguments/
    });
  }
});

test("discarded tables still reject unbalanced arguments and unfinished trailing statements", () => {
  for (const text of ['library(t){timing(){values("1"}}', 'library(t){} trailing(', 'library(t){} \\']) {
    assert.throws(() => parseLiberty(text));
    for (const size of [1, 7, text.length]) assert.throws(() => extract(text, size), /Unclosed|Unfinished|Unterminated/);
  }
});

test("discarded metadata cannot hide missing statement syntax or malformed group headers", () => {
  for (const text of ['library(t){timing(){bad;}}', 'library(t){timing(){values("1") extra;}}',
    'library(t){timing() ignored {}}', 'library(t){timing(){bad}}']) {
    assert.throws(() => parseLiberty(text));
    for (const size of [1, 7, text.length]) assert.throws(() => extract(text, size));
  }
});

test("include_file cannot hide in discarded groups or split tokens", () => {
  for (const text of ['library(t){include_file("other.lib");}', 'library(t){timing(){include_file("other.lib");}}']) {
    assert.throws(() => parseLiberty(text), /include_file/);
    for (const size of [1, 2, 7]) assert.throws(() => extract(text, size), /include_file/);
  }
});
