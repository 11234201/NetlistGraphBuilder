import assert from "node:assert/strict";
import test from "node:test";
import {
  concatSignalSequences, repeatSignalSequence, resizeSignalSequence, querySignalSequence
} from "../../src/netlist/signal_sequence.js";
import { makeSignalLiteral, readSignalLiteralBit } from "../../src/netlist/signal_literal.js";
import { mapSignalAssignment, resolveConnectionSequence } from "../../src/netlist/connection_sequences.js";

const reference = (rootName, left, right, signed = false) => ({
  kind: "reference", rootName, left, right, width: Math.abs(left - right) + 1, signed
});

test("slicing a concatenation retains MSB-first sequence order and ascending ranges", () => {
  const original = concatSignalSequences([reference("a", 0, 7), reference("b", 3, 0)]);
  const { runs, issue } = querySignalSequence(original, { start: 5, width: 5 });
  assert.equal(issue, null);
  assert.deepEqual(runs.map(({ segment, sequencePosition }) =>
    [segment.rootName, segment.left, segment.right, sequencePosition]),
  [["a", 5, 7, 5], ["b", 3, 2, 8]]);
});

test("large repeated ranges stay compact and a query locates individual positions directly", () => {
  const repeated = repeatSignalSequence(reference("a", 7, 0), 1024 ** 3);
  assert.equal(repeated.width, 8 * 1024 ** 3);
  assert.equal(querySignalSequence(repeated).runs[0].segment.kind, "repeat");
  const { runs } = querySignalSequence(repeated, { start: repeated.width - 11, width: 5 });
  assert.deepEqual(runs.map(({ segment }) => [segment.left, segment.right]), [[2, 0], [7, 6]]);
  assert.equal(repeatSignalSequence(reference("a", 7, 0), Number.MAX_SAFE_INTEGER).width, null);
});

test("connection width conversion truncates and extends signed references and vectors", () => {
  const signed = reference("signedBus", 7, 0, true);
  const truncated = resizeSignalSequence(signed, 3);
  assert.deepEqual([truncated.left, truncated.right], [2, 0]);
  const extended = resizeSignalSequence(signed, 16);
  const { runs } = querySignalSequence(extended, { start: 5, width: 3 });
  assert.equal(runs[0].segment.kind, "repeat");
  assert.equal(runs[0].segment.item.left, 7);
  const unsigned = resizeSignalSequence(reference("unsignedBus", 0, 7), 16);
  assert.equal(unsigned.items[0].kind, "fill");
  assert.equal(unsigned.items[0].digits, "0");
  assert.equal(querySignalSequence(unsigned, { maximumSegments: 1 }).issue, "sequence-segment-budget");
});

test("literal positions and four-state extension preserve source sizing", () => {
  const bitString = spelling => {
    const literal = makeSignalLiteral(spelling);
    return Array.from({ length: literal.width }, (_, position) => readSignalLiteralBit(literal, position)).join("");
  };
  assert.equal(bitString("8'd13"), "00001101");
  assert.equal(bitString("6'b1z"), "00001z");
  assert.equal(bitString("4'hz2"), "0010");
  assert.equal(bitString("8'hz2"), "zzzz0010");
  assert.equal(bitString("'shffffffff"), "1".repeat(32));
  assert.equal(bitString("-2"), "1".repeat(31) + "0");
  assert.equal(resizeSignalSequence(makeSignalLiteral("'hx"), 64).items[0].digits, "x");
  assert.equal(resizeSignalSequence(makeSignalLiteral("32'hxxxxxxxx"), 64).items[0].digits, "0");
  assert.equal(resizeSignalSequence(makeSignalLiteral("'1"), 64).items[0].digits, "1");
  const huge = makeSignalLiteral("65537'b1");
  assert.equal(huge.digits.length, 1);
  assert.equal(readSignalLiteralBit(huge, 0), "0");
  assert.equal(readSignalLiteralBit(huge, huge.width - 1), "1");
  assert.equal(makeSignalLiteral("'h100000000").reason, "unsupported-literal-width");
});

test("assignment mapping walks concatenated slices and retains repeated right-hand structure", () => {
  const large = 65537;
  const scope = {
    findDeclaration(name) {
      if (name === "a") return { range: { msb: 0, lsb: 7 }, signed: true };
      if (name === "y") return { range: { msb: large * 8 + 1, lsb: 0 } };
      return undefined;
    },
    evaluateConstant: value => value?.value ?? null
  };
  const expression = {
    kind: "concat", items: [
      { kind: "repeat", count: { value: large }, item: { kind: "reference", rootName: "a" } },
      { kind: "literal", text: "2'bz1" }
    ]
  };
  const result = mapSignalAssignment(resolveConnectionSequence({ kind: "reference", rootName: "y" }, scope),
    resolveConnectionSequence(expression, scope));
  assert.equal(result.issue, null);
  assert.equal(result.connections.length, 2);
  assert.equal(result.connections[0].rhs.kind, "repeat");
  assert.equal(result.connections[0].rhs.count, large);
  assert.deepEqual(result.connections.map(({ lhs, width }) => [lhs.left, lhs.right, width]),
    [[large * 8 + 1, 2, large * 8], [1, 0, 2]]);
});
