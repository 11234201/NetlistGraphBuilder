import { LIBERTY_LIMITS } from "../contracts/liberty.js";

const groups = {
  root: new Set(["library"]), library: new Set(["cell", "type"]),
  cell: new Set(["pin", "pg_pin", "bus", "bundle", "ff", "latch", "ff_bank", "latch_bank"]),
  bus: new Set(["pin"]), bundle: new Set(["pin"])
};
const attributes = new Set([
  "direction", "function", "three_state", "clock", "pg_type", "bus_type", "bus_naming_style",
  "base_type", "data_type", "bit_width", "bit_from", "bit_to", "downto", "members",
  "clocked_on", "next_state", "clear", "preset", "enable", "data_in",
  "nom_process", "nom_voltage", "nom_temperature", "time_unit", "voltage_unit"
]);
export function isLibertyAttribute(name) { return attributes.has(name); }
// Inventory also fingerprints opaque groups and extra state/cell metadata.
// These must survive projection but do not extend the runtime Library IR.
const sequential = new Set(["ff", "latch", "ff_bank", "latch_bank"]);
const inventory = new Set([
  "clock_gating_integrated_cell", "is_clock_gating_cell", "is_macro_cell", "is_memory_cell", "cell_footprint",
  "is_filler_cell", "is_decap_cell", "is_tap_cell", "is_pad", "pad_cell",
  "clock_gate_clock_pin", "clock_gate_enable_pin", "clock_gate_test_pin", "clock_gate_out_pin"
]);

/** Both readers send significant tokens and unescaped line breaks here.
 * Only the text reader needs token values and spans, only the filter needs raw spelling.
 * No argument lists or numeric tables are buffered by the grammar. */
export function createLibertyStatements({ fail, maxDepth = LIBERTY_LIMITS.maxDepth,
  openGroup, closeGroup, attribute, value, startStatement }) {
  const stack = [{ type: "root", keep: true, opaque: false }];
  let current = null, pendingEnd = false;

  function reset() {
    current = null;
    pendingEnd = false;
  }

  function lineBreak() {
    // A newline after ':' or '=' may precede the value. A completed call can
    // still introduce a group if its opening brace is on the following line.
    if (current && !current.keep && !current.depth && (current.closed || current.hasValue)) pendingEnd = true;
  }

  function token(kind, spelling, position, end) {
    // Continue a split arithmetic value starting with an operator. A brace
    // after a closed argument list belongs to that list, even across comments.
    if (pendingEnd && (kind === "}" || (kind === "word" && (current.closed || !/^[+*/-]/.test(spelling))))) reset();
    pendingEnd = false;
    if (current?.closed && kind !== "{" && kind !== ";") fail("Expected '{' or ';' after arguments", position);
    if (kind === "}") {
      if (current?.depth) fail("Unclosed statement arguments", position);
      // The original filter also permits a final discarded scalar before '}'.
      if (current?.hasValue && !current.keep) reset();
      if (current) fail("Missing semicolon before group end", position);
      if (stack.length === 1) fail("Unexpected group end", position);
      if (stack.pop().keep) closeGroup?.(end);
      return;
    }
    if (kind === ";") {
      if (!current) return;
      if (!current.mode || current.depth || (!current.closed && !current.hasValue)) fail("Incomplete statement", position);
      if (current.group) fail("Expected '{' after interface group arguments", position);
      if (current.keep) attribute?.(current);
      reset();
      return;
    }
    const parent = stack.at(-1);
    if (!current) {
      if (kind !== "word") fail("Expected attribute or group name", position);
      const name = spelling;
      if (name === "include_file") fail("include_file is not supported; extraction requires a self-contained library", position);
      const group = parent.keep && !parent.opaque && Boolean(groups[parent.type]?.has(name));
      const opaque = parent.opaque || (parent.type === "cell" && (name === "statetable" || name === "memory"));
      const recognized = parent.keep && !opaque && isLibertyAttribute(name);
      const keep = parent.keep && (opaque || group || sequential.has(parent.type) || recognized || inventory.has(name));
      current = { name, start: position, mode: null, depth: 0, closed: false, hasValue: false, group, opaque, recognized, keep };
      startStatement?.();
      return;
    }
    if (!current.mode) {
      if (kind !== "(" && kind !== ":" && kind !== "=") fail("Expected ':', '=' or '('", position);
      current.mode = kind;
      if (kind === "(") current.depth = 1;
      return;
    }
    if (kind === "{") {
      if (!current.closed || current.recognized) fail("Missing semicolon or invalid group header", position);
      if (stack.length >= maxDepth) fail("maxDepth exceeded", position);
      const keep = parent.keep && (current.group || current.opaque);
      if (keep) openGroup?.(current, position);
      stack.push({ type: current.name, keep, opaque: current.opaque });
      reset();
      return;
    }
    if (current.depth === 0 && (kind === ":" || kind === "=")) {
      // A second assignment would otherwise consume the next attribute as part of this value.
      fail("Missing semicolon before attribute", position);
    }
    if (kind === "(" && ++current.depth > maxDepth) fail("maxDepth exceeded", position);
    if (kind === ")") {
      if (--current.depth < 0) fail("Unexpected ')'", position);
      if (current.depth === 0 && current.mode === "(") current.closed = true;
    }
    if (current.mode !== "(") current.hasValue = true;
    if (current.group || current.recognized) value?.(current, kind, spelling);
  }

  function finish(position) {
    if (stack.length !== 1) fail("Unexpected end of Liberty file: Unclosed Liberty group", position);
    if (current) fail("Unfinished statement", position);
  }

  return { token, lineBreak, finish,
    get expectsName() { return !current || pendingEnd; },
    get statement() { return current; }
  };
}
