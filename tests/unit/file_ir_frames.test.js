import assert from "node:assert/strict";
import test from "node:test";
import { FILE_IR_LIMITS, createFileIrReader, encodeFileIrFrames } from "../../src/foundation/file_ir_frames.js";
import { assertEquivalentInput, parseBrowserInput, serverInputSamples } from "../support/server_input_baseline.js";

const result = { id: "job:42.0", kind: "netlist" };
const invalid = { code: "file-ir.invalid-frame" };
const frames = (value, options = result) => [...encodeFileIrFrames(value, options)];

function roundTrip(input, options = result) {
  const read = createFileIrReader(options);
  let value, count = 0, complete = false;
  for (const frame of encodeFileIrFrames(input, options)) {
    assert.equal(complete, false);
    assert.equal(frame.index, count++);
    const json = JSON.stringify(frame);
    assert.ok(Buffer.byteLength(json) <= FILE_IR_LIMITS.frameBytes);
    value = read(JSON.parse(json));
    complete = frame.done;
    if (!complete) assert.equal(value, undefined);
  }
  assert.equal(complete, true);
  return { value, count };
}

test("JSON frames restore all seven browser reference models without parsing source again", async () => {
  for (const sample of serverInputSamples()) {
    const expected = await parseBrowserInput(sample);
    const { value } = roundTrip(expected, { ...result, kind: sample.kind });
    assertEquivalentInput(value, expected);
  }
});

test("cross-frame keys and values preserve Unicode, aliases, prototypes and special literals", () => {
  const key = "网\uD800\n\\\"".repeat(30000);
  const shared = Object.create(null);
  shared.__proto__ = [undefined, NaN, -0, Infinity, -Infinity, 0n, -(2n ** 63n), 2n ** 63n - 1n];
  const input = { [key]: shared, ["__proto__"]: shared, map: new Map([[undefined, shared], [shared, key]]),
    set: new Set([shared, true, null]), nested: Array(10000).fill(shared) };
  input.self = input;
  const { value, count } = roundTrip(input);
  assert.ok(count > 3);
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.equal(Object.getPrototypeOf(value[key]), null);
  assert.equal(value.__proto__, value[key]);
  assert.deepEqual(value.__proto__.__proto__, shared.__proto__);
  assert.equal(value.map.get(undefined), value[key]);
  assert.equal(value.map.get(value[key]), key);
  assert.ok(value.set.has(value[key]));
  assert.equal(value.nested.at(-1), value[key]);
  assert.equal(value.self, value);
});

test("every string token survives a strict UTF-8 relay, including keys split near surrogate pairs", () => {
  const name = "A".repeat(16383) + "😀B";
  const lone = "\ud800网\udfff".repeat(6000);
  const options = { ...result, limits: { frameTokens: 1 } };
  const input = { [name]: lone, [lone]: name, last: "\ud800" };
  const stream = frames(input, options);
  const read = createFileIrReader(options);
  let value;
  for (const frame of stream) {
    for (const item of frame.tokens.flat()) {
      if (typeof item === "string") assert.equal(Buffer.from(item).toString(), item);
    }
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= FILE_IR_LIMITS.frameBytes);
    value = read(JSON.parse(JSON.stringify(frame)));
  }
  assert.deepEqual(value, input);
  assert.ok(frames(name)[0].tokens.every(token => typeof token === "string" || token[0] === "part"));
  const small = { ...result, limits: { frameBytes: 512 } };
  assert.equal(roundTrip("a😀b😀", small).value, "a😀b😀");
  const limited = { ...result, limits: { stringUnits: 1 } };
  assert.equal(roundTrip("\ud800", limited).value, "\ud800");
  assert.throws(() => frames("\ud800x", limited), invalid);
  assert.throws(() => frames("\ud800x").forEach(createFileIrReader(limited)), invalid);
});

test("a corrupt, duplicate, truncated or out-of-order delivery permanently closes that reader", () => {
  const [first, next] = frames({ message: "a".repeat(FILE_IR_LIMITS.frameBytes + 1) });
  assert.equal(first.done, false);
  for (const bad of [
    { ...first, id: "other" }, { ...first, kind: "timing" }, { ...first, version: 2 },
    { ...first, extra: true }, { ...first, byteLength: first.byteLength + 1 },
    { ...first, checksum: 0 }, { ...first, tokens: first.tokens.slice(1) },
    { ...first, done: true }, { ...first, tokens: [[{}]] }, next,
    { ...first, get id() { assert.fail("frame getter must not run"); } },
    Object.assign(Object.create({ ...first }), { ...first })
  ]) {
    const read = createFileIrReader(result);
    assert.throws(() => read(bad), invalid);
    assert.throws(() => read(first), invalid);
  }
  const read = createFileIrReader(result);
  assert.equal(read(first), undefined);
  assert.throws(() => read(first), invalid);
  const identity = { ...result };
  const bound = createFileIrReader(identity);
  identity.id = "different";
  assert.throws(() => bound({ ...first, id: identity.id }), invalid);
  assert.throws(() => createFileIrReader(identity)({ ...first, id: identity.id }), invalid);
  const [last] = frames(null);
  assert.throws(() => createFileIrReader(result)({ ...last, done: false }), invalid);
  const finished = createFileIrReader(result);
  assert.equal(finished(last), null);
  assert.throws(() => finished(last), invalid);
});

// Give malformed records a valid transport checksum so each case reaches
// the structural decoder instead of merely testing a byte mismatch.
function packet(tokens) {
  const payload = JSON.stringify(tokens);
  const header = { ...result, version: 1, index: 0, done: true, byteLength: Buffer.byteLength(payload) };
  const bytes = Buffer.from(JSON.stringify(header) + payload);
  let a = 1, b = 0;
  for (const byte of bytes) { a = (a + byte) % 65521; b = (b + a) % 65521; }
  return { ...header, checksum: b * 65536 + a, tokens };
}

test("reject invalid counts, fields, references, fragments and unsupported tokens before publication", () => {
  assert.deepEqual(createFileIrReader(result)(packet([["array", 1], 1, ["end"]])), [1]);
  for (const tokens of [
    [["array", FILE_IR_LIMITS.containerLength + 1], ["end"]],
    [["array", -1], ["end"]], [["set", 1.5]], [["map", 1], "key", ["end"]],
    [["array", 0], true, ["end"]], [["array", 2], 1, ["end"]],
    [["record", 2], "__proto__", 1, "__proto__", 2, ["end"]],
    [["dictionary", 1], 0, null, ["end"]], [["set", 2], 1, 1, ["end"]],
    [["map", 2], null, true, null, false, ["end"]],
    [["ref", 0]], [["ref", -1]], [["end"]], [["unknown"]], [1, 2],
    [["part", ""], "done"], [["part", "x".repeat(16384)], null], [["bigint", "1n"]],
    ["\ud800"], [["part", "\ud800"], "\udc00"], [["utf16"], ""], [["utf16", 1234], ""],
    [["utf16", ""], ""], [["utf16", "d800x"], ""], [["utf16", "zzz0"], ""],
    [["utf16", "d800"], "x"], [["utf16", "d800"], ["part", "x"], ""],
    [["part", "x"], ["utf16", "d800"], ""], [["utf16", "d800"], ["utf16", "dc00"], ""],
    [["utf16", "d800"]], [["utf16", "d800".repeat(4097)], ""]
  ]) assert.throws(() => createFileIrReader(result)(packet(tokens)), invalid);
});

test("sender and receiver bound encoded bytes, frames, depth, declared slots, containers and long strings", () => {
  const input = { items: [1, 2] };
  const size = Buffer.byteLength(JSON.stringify(frames(input)[0]));
  for (const [value, limits] of [
    [input, { totalBytes: size - 1 }], [input, { depth: 1 }], [input, { containerLength: 1 }],
    [input, { containers: 1 }], [input, { slots: 3 }], ["abc", { stringUnits: 2 }],
    ["n".repeat(FILE_IR_LIMITS.frameBytes + 1), { frames: 1 }], [null, { frameBytes: 64 }]
  ]) {
    const options = { ...result, limits };
    assert.throws(() => frames(value, options), invalid);
    const read = createFileIrReader(options);
    assert.throws(() => frames(value).forEach(read), invalid);
  }
  assert.deepEqual(roundTrip(input, { ...result, limits: { totalBytes: size, depth: 2, slots: 4 } }).value, input);
  const text = "a".repeat(5000);
  const small = { ...result, limits: { frameBytes: 4096 } };
  const split = frames(text, small);
  assert.ok(split.length > 1 && split.every(frame => Buffer.byteLength(JSON.stringify(frame)) <= 4096));
  assert.equal(split.map(createFileIrReader(result)).at(-1), text);
  assert.throws(() => createFileIrReader(small)(frames(text)[0]), invalid);
  assert.throws(() => createFileIrReader({ ...result, limits: { depth: FILE_IR_LIMITS.depth + 1 } }), invalid);
});

test("unsupported source objects, properties and scalar types fail explicitly without executing accessors", () => {
  for (const value of [new Date(), new Uint8Array(1), Symbol(), 2n ** 63n, () => {}, new Array(3),
    { [Symbol()]: 3 }, { get key() { assert.fail("getter must not run"); } },
    Object.defineProperty({}, "hidden", { value: 1 }), Object.assign(new Map(), { extra: 1 })]) {
    assert.throws(() => frames(value), invalid);
  }
});

test("capacity counters accept the boundary and reject the next item in either direction", () => {
  const nested = depth => Array.from({ length: depth }).reduce(value => [value], null);
  for (const [name, build] of [
    ["depth", nested], ["containerLength", size => Array(size).fill(0)],
    ["slots", size => Array(size).fill(null)], ["containers", size => Array.from({ length: size - 1 }, () => ({}))],
    ["stringUnits", size => "网".repeat(size)]
  ]) {
    const options = { ...result, limits: { [name]: 4 } };
    for (const size of [3, 4]) assert.deepEqual(roundTrip(build(size), options).value, build(size));
    const tooLarge = build(5);
    assert.throws(() => frames(tooLarge, options), invalid);
    assert.throws(() => frames(tooLarge).forEach(createFileIrReader(options)), invalid);
  }
  const maxDepth = FILE_IR_LIMITS.depth;
  assert.deepEqual(roundTrip(nested(maxDepth)).value, nested(maxDepth));
  assert.throws(() => frames(nested(maxDepth + 1)), invalid);
  for (const name of ["frameBytes", "totalBytes"]) {
    const bytes = Buffer.byteLength(JSON.stringify(frames(0)[0]));
    for (const offset of [-1, 0, 1]) {
      const options = { ...result, limits: { [name]: bytes - offset } };
      if (offset <= 0) assert.equal(roundTrip(0, options).value, 0);
      else {
        assert.throws(() => frames(0, options), invalid);
        assert.throws(() => frames(0).forEach(createFileIrReader(options)), invalid);
      }
    }
  }
});

test("frame token and sequence quotas remain binding even for tiny payloads", () => {
  const options = { ...result, limits: { frameTokens: 4, frames: 2 } };
  for (const count of [3, 4, 5, 8]) {
    const input = Array(count - 2).fill(null);
    assert.equal(roundTrip(input, options).count, Math.ceil(count / 4));
    if (count > 4) assert.throws(() => frames(input).forEach(createFileIrReader(options)), invalid);
  }
  const input = Array(7).fill(null);
  assert.throws(() => frames(input, options), invalid);
  const third = frames(input, { ...result, limits: { frameTokens: 4 } });
  assert.throws(() => third.forEach(createFileIrReader(options)), invalid);
});

test("every stream prefix is incomplete and a missing middle frame is terminal", () => {
  const options = { ...result, limits: { frameTokens: 1 } };
  const input = frames({ field: "value" }, options);
  const read = createFileIrReader(options);
  assert.equal(read(input[0]), undefined);
  assert.throws(() => read(input[2]), invalid);
  assert.throws(() => read(input[1]), invalid);
  for (let i = 0; i < input.length - 1; i++) {
    const retry = createFileIrReader(options);
    input.slice(0, i).forEach(frame => assert.equal(retry(frame), undefined));
    assert.throws(() => retry({ ...input[i], done: true }), invalid);
  }
});
