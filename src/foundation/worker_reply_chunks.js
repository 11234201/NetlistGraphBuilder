// One dictionary per message. Structured clone preserves object sharing within
// one message, but repeats strings (notably the same edge IDs on many wires).
// Reserve nonnegative integers for references. Literal numbers follow NUMBER.
const RECORD = -1, ARRAY = -2, MAP = -3, SET = -4, END = -5;
const NUMBER = -6, TEXT_PART = -7, VIEW = -8, DENSE = -9;
const MAX_TOKENS = 65536;
const MAX_TEXT = 256 * 1024; // UTF-16 code units, including property names

// Only the explicitly owned scene index buffers may change ownership.
// The generator suspends at a message boundary until the receiver asks for
// more. It never builds a second copy of the complete result.
export function* workerMessageChunks(result, ownedBuffers = []) {
  const objects = new WeakMap(), strings = new Map();
  let nextId = 0, tokens = [], transfer = [], characters = 0;
  function flush() {
    const chunk = { tokens, transfer };
    tokens = [];
    transfer = [];
    characters = 0;
    return chunk;
  }
  function* write(value) {
    if (tokens.length + 2 > MAX_TOKENS) yield flush();
    if (typeof value === "number") {
      tokens.push(NUMBER, value);
    } else if (typeof value === "string") {
      const id = strings.get(value);
      if (id !== undefined) { tokens.push(id); return; }
      strings.set(value, nextId++);
      let start = 0;
      while (value.length - start > MAX_TEXT - characters) {
        const end = start + MAX_TEXT - characters;
        if (end > start) tokens.push(TEXT_PART, value.slice(start, end));
        yield flush();
        start = end;
      }
      tokens.push(value.slice(start));
      characters += value.length - start;
    } else if (value === null || typeof value !== "object") {
      // Unsupported literals such as functions still fail structured clone.
      tokens.push(value);
    } else if (objects.has(value)) {
      tokens.push(objects.get(value));
    } else {
      objects.set(value, nextId++);
      if (ArrayBuffer.isView(value) && ownedBuffers.includes(value.buffer)) {
        tokens.push(VIEW, value);
        transfer.push(value.buffer);
        return;
      }
      if (value instanceof Map) {
        tokens.push(MAP);
        for (const [key, item] of value) { yield* write(key); yield* write(item); }
      } else if (value instanceof Set) {
        tokens.push(SET);
        for (const item of value) yield* write(item);
      } else {
        const keys = Object.keys(value);
        // Index keys precede named properties in Object.keys. Omit them on
        // dense lists, in particular the long runs of wire memberships.
        const dense = Array.isArray(value) && keys.length === value.length &&
          (!keys.length || keys.at(-1) === String(value.length - 1));
        if (Array.isArray(value)) tokens.push(dense ? DENSE : ARRAY, value.length);
        else if ([null, Object.prototype].includes(Object.getPrototypeOf(value))) tokens.push(RECORD);
        else throw new TypeError("Unsupported Worker message object");
        for (const key of keys) {
          if (!dense) yield* write(key);
          yield* write(value[key]);
        }
      }
      if (tokens.length === MAX_TOKENS) yield flush();
      tokens.push(END);
    }
  }
  yield* write(result);
  return flush();
}

export function createWorkerMessageReader(direction = "response") {
  function invalid() {
    throw new TypeError(`Invalid Worker ${direction} chunk`);
  }
  const refs = [], stack = [], fragments = [];
  let root, started = false, sequence = 0;
  function append(value) {
    const frame = stack.at(-1);
    if (!frame) {
      if (started) invalid();
      started = true;
      root = value;
      return;
    }
    const target = frame.target;
    if (frame.position !== undefined) {
      if (frame.position >= target.length) invalid();
      target[frame.position++] = value;
    } else if (target instanceof Set) target.add(value);
    else if (!frame.hasKey) {
      frame.key = value;
      frame.hasKey = true;
    } else {
      const key = frame.key;
      if (target instanceof Map) target.set(key, value);
      else if (typeof key !== "string") invalid();
      else if (key === "__proto__") Object.defineProperty(target, key,
        { value, enumerable: true, writable: true, configurable: true });
      else target[key] = value;
      frame.hasKey = false;
    }
  }
  return function read({ index, done, tokens }) {
    if (sequence++ !== index || typeof done !== "boolean" || !Array.isArray(tokens)) invalid();
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (typeof token === "string") {
        const value = fragments.length ? fragments.join("") + token : token;
        fragments.length = 0;
        refs.push(value);
        append(value);
      } else if (token === TEXT_PART) {
        if (typeof tokens[++i] !== "string") invalid();
        fragments.push(tokens[i]);
      } else if (fragments.length) invalid();
      else if (token === END) {
        const frame = stack.pop();
        if (!frame || frame.hasKey || frame.position !== undefined && frame.position !== frame.target.length) invalid();
      } else if (token === NUMBER) {
        if (typeof tokens[++i] !== "number") invalid();
        append(tokens[i]);
      } else if (token === VIEW) {
        if (!ArrayBuffer.isView(tokens[++i])) invalid();
        refs.push(tokens[i]);
        append(tokens[i]);
      } else if (token === RECORD || token === ARRAY || token === DENSE || token === MAP || token === SET) {
        const array = token === ARRAY || token === DENSE;
        if (array && !Number.isSafeInteger(tokens[i + 1])) invalid();
        const target = array ? new Array(tokens[++i]) :
          token === MAP ? new Map() : token === SET ? new Set() : {};
        refs.push(target);
        append(target);
        stack.push({ target, key: undefined, hasKey: false, position: token === DENSE ? 0 : undefined });
      } else if (typeof token === "number") {
        if (!Number.isSafeInteger(token) || token < 0 || token >= refs.length) invalid();
        append(refs[token]);
      } else if (token === null || ["boolean", "undefined", "bigint"].includes(typeof token)) append(token);
      else invalid();
    }
    if (done) {
      if (!started || stack.length || fragments.length) invalid();
      return root;
    }
  };
}
