// File IR v1. Send a flat stream of JSON scalars and short tagged tuples.
// Domain schemas and authorization belong to the caller. The reader accepts
// only the next frame of one result and never publishes an incomplete root.
export const FILE_IR_LIMITS = Object.freeze({
  frameBytes: 256 * 1024, totalBytes: 256 * 1024 * 1024, frames: 8192,
  depth: 128, containerLength: 2_000_000, containers: 2_000_000,
  slots: 12_000_000, stringUnits: 16 * 1024 * 1024, frameTokens: 16_384
});

const MAX_PART = 16 * 1024;
const HEADER_ALLOWANCE = 512;
// With the Unicode flag this matches only unpaired UTF-16 code units.
const loneSurrogate = /[\ud800-\udfff]/u;
const fields = ["id", "kind", "version", "index", "done", "byteLength", "checksum", "tokens"];
const utf8 = new TextEncoder();
const literals = new Map([
  ["undefined", undefined], ["nan", NaN], ["infinity", Infinity], ["-infinity", -Infinity], ["-0", -0]
]);

function check(ok, reason = "invalid frame") {
  if (!ok) throw Object.assign(new TypeError("File IR: " + reason), { code: "file-ir.invalid-frame" });
}

function budget({ id, kind, limits = {} } = {}) {
  check(typeof id === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(id) &&
    typeof kind === "string" && /^[a-z][a-z0-9-]{0,62}$/.test(kind), "invalid identity");
  const cap = { ...FILE_IR_LIMITS };
  for (const [name, value] of Object.entries(limits)) {
    check(Object.hasOwn(cap, name) && Number.isSafeInteger(value) && value > 0 && value <= cap[name], "invalid limit");
    cap[name] = value;
  }
  let bytes = 0, slots = 0, containers = 0;
  return {
    id, kind, cap,
    part: Math.max(2, Math.min(MAX_PART, Math.floor((cap.frameBytes - HEADER_ALLOWANCE - 32) / 6))),
    open(depth, length, pairs) {
      check(Number.isSafeInteger(length) && length >= 0 && length <= cap.containerLength, "invalid container length");
      slots += length * (pairs ? 2 : 1);
      check(depth <= cap.depth, "depth budget exceeded");
      check(++containers <= cap.containers, "container budget exceeded");
      check(slots <= cap.slots, "slot budget exceeded");
    },
    frame(index, done, tokens) {
      // Measure actual UTF-8 on the wire, including escaping and the envelope.
      const payload = utf8.encode(JSON.stringify(tokens));
      const header = { id, kind, version: 1, index, done, byteLength: payload.length };
      // Detect accidental corruption of either the envelope or the payload.
      // The broker still checks ownership and authorizes each read.
      let a = 1, b = 0;
      for (const bytes of [utf8.encode(JSON.stringify(header)), payload]) {
        for (const byte of bytes) { a = (a + byte) % 65521; b = (b + a) % 65521; }
      }
      header.checksum = b * 65536 + a;
      const size = JSON.stringify({ ...header, tokens: [] }).length - 2 + payload.length;
      bytes += size;
      check(index < cap.frames && size <= cap.frameBytes && bytes <= cap.totalBytes, "frame budget exceeded");
      return { ...header, tokens };
    }
  };
}

function* tokensFor(root, usage) {
  const refs = new WeakMap();
  let next = 0;
  function* write(value, depth) {
    if (typeof value === "string") {
      check(value.length <= usage.cap.stringUnits, "string too long");
      // Python and native JSON relays require every token to be valid UTF-8.
      // Preserve ill-formed JS strings as bounded hex fragments plus "".
      if (loneSurrogate.test(value)) {
        const step = Math.min(usage.part, MAX_PART / 4);
        check(value.length <= FILE_IR_LIMITS.frames * step, "too many fragments");
        for (let start = 0; start < value.length; start += step) {
          let hex = "";
          for (let i = start; i < Math.min(start + step, value.length); i++)
            hex += value.charCodeAt(i).toString(16).padStart(4, "0");
          yield ["utf16", hex];
        }
        yield "";
        return;
      }
      let start = 0, fragments = 0;
      while (value.length - start > usage.part) {
        check(++fragments <= FILE_IR_LIMITS.frames, "too many fragments");
        let end = start + usage.part;
        if ((value.charCodeAt(end) & 0xfc00) === 0xdc00) end--;
        yield ["part", value.slice(start, end)];
        start = end;
      }
      yield value.slice(start);
    } else if (value === null || typeof value === "boolean" ||
        (Number.isFinite(value) && !Object.is(value, -0))) yield value;
    else if (typeof value === "number" || value === undefined) {
      for (const [tag, literal] of literals) if (Object.is(literal, value)) yield [tag];
    } else if (typeof value === "bigint") {
      check(BigInt.asIntN(64, value) === value, "unsupported integer width");
      yield ["bigint", String(value)];
    } else if (refs.has(value)) yield ["ref", refs.get(value)];
    else {
      check(typeof value === "object", "unsupported value");
      refs.set(value, next++);
      const prototype = Object.getPrototypeOf(value);
      const map = prototype === Map.prototype;
      if (map || prototype === Set.prototype) {
        check(!Reflect.ownKeys(value).length, "custom collection fields");
        usage.open(depth, value.size, map);
        yield [map ? "map" : "set", value.size];
        for (const entry of value) {
          if (map) yield* write(entry[0], depth + 1);
          yield* write(map ? entry[1] : entry, depth + 1);
        }
      } else {
        const array = Array.isArray(value);
        check(array ? prototype === Array.prototype : prototype === null || prototype === Object.prototype, "unsupported object");
        if (array) usage.open(depth, value.length, false);
        const keys = Reflect.ownKeys(value);
        if (array) check(keys.pop() === "length" && keys.length === value.length, "expected dense array");
        else usage.open(depth, keys.length, true);
        yield [array ? "array" : prototype === null ? "dictionary" : "record", keys.length];
        for (const key of keys) {
          const field = Object.getOwnPropertyDescriptor(value, key);
          check(typeof key === "string" && field.enumerable && Object.hasOwn(field, "value"), "unsupported property");
          if (!array) yield* write(key, depth + 1);
          yield* write(field.value, depth + 1);
        }
      }
      yield ["end"];
    }
  }
  yield* write(root, 1);
}

// Count the compact JSON representation. Most identifiers are plain ASCII.
// Reserve space for the envelope, then check the exact frame size before yield.
function scalarBytes(value) {
  if (typeof value !== "string") return String(value).length;
  return /[^\x20-\x7e]|["\\]/.test(value) ? utf8.encode(JSON.stringify(value)).length : value.length + 2;
}

export function* encodeFileIrFrames(value, options) {
  const usage = budget(options);
  let tokens = [], index = 0, estimate = HEADER_ALLOWANCE;
  for (const token of tokensFor(value, usage)) {
    const size = 1 + (Array.isArray(token)
      ? token[0].length + 4 + (token.length === 2 ? 1 + scalarBytes(token[1]) : 0)
      : scalarBytes(token));
    if (tokens.length && (estimate + size > usage.cap.frameBytes || tokens.length >= usage.cap.frameTokens)) {
      yield usage.frame(index++, false, tokens);
      tokens = [];
      estimate = HEADER_ALLOWANCE;
    }
    estimate += size;
    tokens.push(token);
  }
  yield usage.frame(index, true, tokens);
}

export function createFileIrReader(options) {
  const usage = budget(options);
  const refs = [], stack = [], parts = [];
  let index = 0, root, started = false, closed = false, units = 0, hex = false;

  function append(value) {
    const parent = stack.at(-1);
    if (!parent) {
      check(!started, "multiple roots");
      root = value;
      started = true;
      return;
    }
    check(parent.remaining-- > 0, "too many entries");
    const target = parent.target;
    if (Array.isArray(target)) target.push(value);
    else if (target instanceof Set) {
      check(!target.has(value), "duplicate set entry");
      target.add(value);
    } else if (parent.remaining % 2) parent.key = value;
    else if (target instanceof Map) {
      check(!target.has(parent.key), "duplicate map entry");
      target.set(parent.key, value);
    } else {
      check(typeof parent.key === "string" && !Object.hasOwn(target, parent.key), "invalid field");
      Object.defineProperty(target, parent.key, { value, enumerable: true, writable: true, configurable: true });
    }
  }

  function consume(token) {
    if (typeof token === "string" || Array.isArray(token) && (token[0] === "part" || token[0] === "utf16")) {
      const last = typeof token === "string";
      let text = last ? token : token[1];
      check(last || token.length === 2 && typeof text === "string" && text.length > 0, "invalid fragment");
      if (!last) {
        check(!parts.length || hex === (token[0] === "utf16"), "mixed fragments");
        hex = token[0] === "utf16";
        if (hex) {
          check(text.length % 4 === 0 && !/[^0-9a-f]/.test(text), "invalid UTF-16");
          text = text.replace(/..../g, unit => String.fromCharCode(parseInt(unit, 16)));
        }
      }
      units += text.length;
      check(units <= usage.cap.stringUnits, "string too long");
      if (!last) {
        check(parts.length < FILE_IR_LIMITS.frames, "too many fragments");
        parts.push(text);
      } else {
        const value = parts.length ? parts.join("") + text : text;
        check(!hex || text === "" && loneSurrogate.test(value), "invalid UTF-16 terminator");
        append(value);
        hex = false;
        parts.length = 0;
        units = 0;
      }
      return;
    }
    check(!parts.length, "interrupted string");
    if (!Array.isArray(token)) return append(token);
    const [tag, arg] = token;
    if (token.length === 1) {
      if (tag === "end") check(stack.pop()?.remaining === 0, "incomplete container");
      else {
        check(literals.has(tag), "unknown literal");
        append(literals.get(tag));
      }
    } else if (tag === "ref") {
      check(Number.isSafeInteger(arg) && arg >= 0 && arg < refs.length, "invalid reference");
      append(refs[arg]);
    } else if (tag === "bigint") {
      check(typeof arg === "string" && /^-?(0|[1-9][0-9]{0,18})$/.test(arg), "invalid integer");
      const value = BigInt(arg);
      check(String(value) === arg && BigInt.asIntN(64, value) === value, "unsupported integer width");
      append(value);
    } else {
      const record = tag === "record" || tag === "dictionary";
      check(record || tag === "array" || tag === "map" || tag === "set", "unknown container");
      const pairs = record || tag === "map";
      usage.open(stack.length + 1, arg, pairs);
      const target = tag === "array" ? [] : tag === "map" ? new Map() : tag === "set" ? new Set() :
        tag === "dictionary" ? Object.create(null) : {};
      refs.push(target);
      append(target);
      stack.push({ target, remaining: arg * (pairs ? 2 : 1) });
    }
  }

  function decode(frame) {
    check(frame && Object.getPrototypeOf(frame) === Object.prototype && Reflect.ownKeys(frame).length === fields.length &&
      fields.every(key => {
        const field = Object.getOwnPropertyDescriptor(frame, key);
        return field?.enumerable && Object.hasOwn(field, "value");
      }));
    check(frame.id === usage.id && frame.kind === usage.kind && frame.version === 1 &&
      frame.index === index && typeof frame.done === "boolean" && Number.isSafeInteger(frame.byteLength) &&
      frame.byteLength > 0 && frame.byteLength <= usage.cap.frameBytes);
    const { tokens, done } = frame;
    check(Array.isArray(tokens) && tokens.length > 0 && tokens.length <= usage.cap.frameTokens);
    // Validate the flat shape before re-serializing anything supplied by a peer.
    let characters = 0;
    function scalar(value) {
      if (typeof value === "string") {
        characters += value.length;
        check(value.length <= MAX_PART && characters <= usage.cap.frameBytes && !loneSurrogate.test(value));
      } else check(value === null || typeof value === "boolean" || Number.isFinite(value) && !Object.is(value, -0));
    }
    for (const token of tokens) {
      if (!Array.isArray(token)) scalar(token);
      else {
        check(token.length === 1 || token.length === 2);
        for (const item of token) scalar(item);
      }
    }
    const expected = usage.frame(index++, done, tokens);
    check(frame.byteLength === expected.byteLength && frame.checksum === expected.checksum, "damaged payload");
    for (const token of tokens) consume(token);
    check(done === (started && !stack.length && !parts.length), "invalid final frame");
    closed = done;
    if (done) return root;
  }
  return function read(frame) {
    check(!closed, "reader closed");
    closed = true;
    try { return decode(frame); }
    finally {
      if (closed) {
        root = undefined;
        refs.length = stack.length = parts.length = 0;
      }
    }
  };
}
