import { LIBERTY_LIMITS } from "../contracts/liberty.js";

const groups = {
  root: new Set(["library"]), library: new Set(["cell", "type"]),
  cell: new Set(["pin", "pg_pin", "bus", "bundle", "ff", "latch", "ff_bank", "latch_bank", "statetable", "memory"]),
  bus: new Set(["pin"]), bundle: new Set(["pin"])
};
const sequential = new Set(["ff", "latch", "ff_bank", "latch_bank"]);
const attributes = new Set([
  "direction", "function", "three_state", "clock", "pg_type", "bus_type", "bus_naming_style",
  "base_type", "data_type", "bit_width", "bit_from", "bit_to", "downto", "members",
  "clocked_on", "next_state", "clear", "preset", "enable", "data_in",
  "nom_process", "nom_voltage", "nom_temperature", "time_unit", "voltage_unit",
  "clock_gating_integrated_cell", "is_clock_gating_cell", "is_macro_cell", "is_memory_cell", "cell_footprint",
  "is_filler_cell", "is_decap_cell", "is_tap_cell", "is_pad", "pad_cell",
  "clock_gate_clock_pin", "clock_gate_enable_pin", "clock_gate_test_pin", "clock_gate_out_pin"
]);

/** Incremental structural interface filter. It never interprets or rewrites expressions.
 * Keep bounded interface statements; discard numeric tables as they stream past.
 * Opaque state/memory groups remain intact so inventory can fingerprint them.
 */
export function createLibertyInterfaceExtractor({ name = "library.lib", maxStatement = LIBERTY_LIMITS.maxToken,
  maxDepth = LIBERTY_LIMITS.maxDepth } = {}) {
  const stack = [{ type: "root", keep: true, opaque: false }];
  let current, quoted = false, escaped = false, comment = null, star = false, slash = false, continuation = false;
  let line = 1, column = 1, emitted = [];
  const fail = (message) => {
    throw Object.assign(new Error(`${name}:${line}:${column}: ${message}`), {code:"liberty.interface-extraction-failed"});
  };
  const reset = () => { current = { name: "", text: "", named: false, keep: null, mode: null, depth: 0, closed: false }; };
  const append = (character) => {
    if (current.keep === false) return;
    current.text += character;
    if (current.text.length > maxStatement) fail("maxStatement exceeded in retained interface");
  };
  const nameDone = () => {
    if (current.named || !current.name) return;
    if (current.name === "include_file") fail("include_file is not supported; extraction requires a self-contained library");
    current.named = true;
    const parent = stack.at(-1);
    current.keep = Boolean(parent.keep && (parent.opaque || sequential.has(parent.type) ||
      attributes.has(current.name) || groups[parent.type]?.has(current.name)));
    if (!current.keep) current.text = "";
  };
  function normal(character) {
    if (!current.name && /\s/.test(character)) return;
    if (!current.named && !/[\s(){}:;,=]/.test(character)) {
      current.name += character; append(character); return;
    }
    nameDone();
    if (current.closed && !/[\s{;]/.test(character)) fail("Expected '{' or ';' after arguments");
    if (character === "{") {
      if (!current.name || current.mode !== "(" || current.depth !== 0) fail("Invalid group header");
      if (stack.length >= maxDepth) fail("maxDepth exceeded");
      const parent = stack.at(-1), type = current.name;
      const keep = Boolean(parent.keep && (parent.opaque || groups[parent.type]?.has(type)));
      const opaque = parent.opaque || ["statetable", "memory"].includes(type);
      if (keep) emitted.push(current.text + "{\n");
      stack.push({ type, keep, opaque }); reset(); return;
    }
    if (character === "}") {
      if (current.depth !== 0) fail("Unclosed statement arguments");
      if (current.name && (current.keep || ![":", "="].includes(current.mode))) fail("Missing semicolon in interface statement");
      if (stack.length === 1) fail("Unexpected group end");
      if (stack.pop().keep) emitted.push("}\n");
      reset(); return;
    }
    if (character === ";") {
      if (current.depth !== 0) fail("Unclosed statement arguments");
      if (current.name && ![":", "=", "("].includes(current.mode)) fail("Incomplete statement");
      if (current.name && current.keep) emitted.push(current.text + ";\n");
      reset(); return;
    }
    if (!current.mode && ["(", ":", "="].includes(character)) current.mode = character;
    if (character === "(") current.depth += 1;
    if (character === ")" && --current.depth < 0) fail("Unexpected ')'");
    if (character === ")" && current.depth === 0 && current.mode === "(") current.closed = true;
    if (current.depth > maxDepth) fail("maxDepth exceeded");
    append(character);
    // Some supplied ASAP7 files omit ';' after area. Only discarded metadata
    // may end at a newline; retained pin/state syntax still requires validation.
    if (character === "\n" && !current.keep && [":", "="].includes(current.mode) && current.depth === 0) reset();
  }
  function character(value) {
    if (comment === "line") {
      if (value === "\n") { comment = null; normal(value); }
      return;
    }
    if (comment === "block") {
      if (star && value === "/") { comment = null; star = false; }
      else star = value === "*";
      return;
    }
    if (quoted) {
      append(value);
      if (escaped) escaped = false;
      else if (value === "\\") escaped = true;
      else if (value === '"') quoted = false;
      return;
    }
    if (continuation) {
      continuation = false;
      if (value === "\n" || value === "\r") return;
      normal("\\");
    }
    if (slash) {
      slash = false;
      if (value === "/" || value === "*") { comment = value === "/" ? "line" : "block"; append(" "); return; }
      normal("/");
    }
    if (value === "/") { slash = true; return; }
    // At statement boundaries the ordinary reader treats backslash-newline as
    // trivia. Preserve other backslashes, including those inside identifiers.
    if ((!current.name || current.closed) && value === "\\") { continuation = true; return; }
    if (value === '"') {
      if (current.closed) fail("Expected '{' or ';' after arguments");
      nameDone(); quoted = true; append(value); return;
    }
    normal(value);
  }
  reset();
  return {
    feed(text) {
      emitted = [];
      for (const value of text) {
        character(value);
        if (value === "\n") { line += 1; column = 1; } else column += 1;
      }
      return emitted;
    },
    finish() {
      if (slash) normal("/");
      if (continuation) normal("\\");
      if (quoted || comment === "block") fail("Unterminated string or comment");
      if (stack.length !== 1) fail("Unclosed Liberty group");
      nameDone();
      if (current.name) fail("Unfinished statement");
    }
  };
}
