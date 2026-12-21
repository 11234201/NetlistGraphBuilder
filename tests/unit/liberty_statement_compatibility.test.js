import assert from "node:assert/strict";
import test from "node:test";
import { LIBERTY_LIMITS } from "../../src/contracts/liberty.js";
import { buildLibertyModel } from "../../src/infer/liberty_model.js";
import { createLibertyInterfaceExtractor } from "../../src/parser/liberty_interface_extractor.js";
import { parseLiberty } from "../../src/parser/liberty_parser.js";

function extract(text, size) {
  const reader = createLibertyInterfaceExtractor(), output = [];
  for (let i = 0; i < text.length; i += size) output.push(...reader.feed(text.slice(i, i + size)));
  reader.finish();
  return output.join("");
}

function checkBuffer(text) {
  const model = buildLibertyModel(parseLiberty(text));
  assert.deepEqual(model.diagnostics, []);
  assert.deepEqual(Object.keys(model.cells), ["BUF"]);
  const { pins, logic } = model.cells.BUF;
  assert.deepEqual(Object.values(pins).map(pin => [pin.name, pin.direction, pin.function]),
    [["A", "input", null], ["Y", "output", "A"]], text);
  assert.equal(logic.kind, "buf");
  assert.equal(pins.Y.span.start.offset, text.indexOf("pin(Y)"));
}

function checkBothReaders(source) {
  for (const text of [source, source.replaceAll("\n", "\r\n")]) {
    checkBuffer(text);
    for (const size of [1, 7, text.length]) {
      const result = extract(text, size);
      assert.doesNotMatch(result, /area|capacitance|wire_load|fanout_length|internal_power|values/);
      checkBuffer(result);
    }
  }
}

test("discarded scalar values cannot absorb the following pin, direction or function", () => {
  for (const operator of [":", "="]) {
    for (const gap of [" ", "\n", " // value follows\n", " \\\n", " /* comment */\n"]) {
      for (const end of [";", "\n"]) {
        const value = `${operator}${gap} 1.25${end}`;
        checkBothReaders(`library(t) { cell(BUF) {
          area ${value} pin(A) { capacitance ${value} direction:input; }
          pin(Y) { direction:output; capacitance ${value} function:"A"; }
        } }`);
      }
    }
  }
});

test("omitted metadata terminators before calls, retained groups and closing braces preserve the interface", () => {
  checkBothReaders(`library(t) {
    wire_load("ZeroWireload")
    {
      fanout_length(1,0.0000)
      fanout_length(2,0.0000) // last entry
    }
    capacitive_load_unit(1,pf)
    cell(BUF) {
      pin(A) { direction:input; }
      pin(Y) {
        direction:output;
        internal_power()
        /* still a group */ {
          rise_power(lut)
          { index_1("0.1,0.2");
            values("1.0,2.0")
          }
        }
        function:"A";
      }
    }
  }`);
});

test("retained attributes require a semicolon before another attribute, group or closing brace", () => {
  for (const gap of [" ", "\n", "\r\n"]) {
    for (const body of [
      `direction:output${gap}function:"A";`,
      `function:"A"${gap}direction:output;`,
      `direction:output${gap}timing() {}`,
      `direction:output${gap}`
    ]) {
      const text = `library(t) { cell(BUF) { pin(Y) { ${body}} } }`;
      assert.throws(() => parseLiberty(text), /semicolon|';'|group arguments/i, text);
      for (const size of [1, 7, text.length]) assert.throws(() => extract(text, size),
        { code: "liberty.interface-extraction-failed" }, text);
    }
  }
});

test("group and attribute mix-ups cannot silently remove an interface", () => {
  for (const body of ["pin(A);", "pin(A):input;", "pin(Y){function(A){} direction:output;}"]) {
    const text = `library(t){cell(C){${body}}}`;
    assert.throws(() => parseLiberty(text), { code: "liberty.syntax-error" });
    assert.throws(() => extract(text, 1), { code: "liberty.interface-extraction-failed" });
  }
});

test("unquoted continuations, bus ranges and comment separators survive single-character chunks", () => {
  const expression = "D[3:0] \\\r\n & EN";
  const text = `/* note */library(t){cell(C){constructor(){ignored:1;} pin(Y){direction:output;function:${expression};}}}`;
  const output = extract(text, 1);
  assert.ok(output.includes(expression));
  const value = source => parseLiberty(source).libraries[0].groups[0].groups[0].attributes.function;
  assert.equal(value(text), "D[3:0] & EN");
  assert.equal(value(output), value(text));
  const reader = createLibertyInterfaceExtractor({ maxStatement: 10 });
  assert.equal(reader.feed("/* note */library(t){}").join(""), " library(t){\n}\n");
  reader.finish();
});

test("a lexer pause cannot consume the line break separating metadata and the next group", () => {
  const prefix = "library(t){cell(BUF){area : 1.2 ";
  checkBothReaders(prefix + " ".repeat(LIBERTY_LIMITS.sliceCharacters - prefix.length - 1) +
    '\npin(A){direction:input;}pin(Y){direction:output;function:"A";}}}');
});
