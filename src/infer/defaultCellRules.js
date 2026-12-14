import { getYosysOperatorType } from "./yosys_operator_profiles.js";

const OUTPUT_PINS = new Set(["Z", "ZN", "Y", "Q", "QN", "CO"]);
const INVERTING_OUTPUT_GATES = new Set(["nand", "nor", "inv", "xnor", "aoi", "oai"]);
const MUX_SELECT_PINS = /^(S|S\d+|SEL|SELECT)$/;
export const isMuxSelectPinName = (name) => typeof name === "string" && MUX_SELECT_PINS.test(name.toUpperCase());
export const CELL_NAMING_VERSION = 7;

const binary = Object.freeze(["ADD", "SUB", "MUL", "DIV", "MOD", "POW", "AND", "OR", "XOR", "XNOR"]);
const comparisons = Object.freeze(["LT", "LE", "GT", "GE", "EQ", "NE", "EQX", "NEX"]);
const logical = Object.freeze(["LOGIC_AND", "LOGIC_OR"]);
const unary = Object.freeze(["NEG", "POS", "NOT", "BUF", "LOGIC_NOT", "REDUCE_AND", "REDUCE_OR", "REDUCE_XOR", "REDUCE_XNOR", "REDUCE_NAND", "REDUCE_NOR", "REDUCE_BOOL"]);
const shifts = Object.freeze(["SHL", "SHR", "SSHL", "SSHR"]);
export const SUPPORTED_OPERATOR_FAMILIES = Object.freeze([
  ...binary, ...comparisons, ...logical, ...unary, ...shifts,
  "MUX", "SELECTOR", "PMUX", "TRIBUF", "SLICE", "FA", "HA", "ADDC", "TADD", "DFF", "LATCH"
]);
export const OPERATOR_GROUPS = Object.freeze({ binary, comparisons, logical, unary, shifts });
const tokens = new Map(SUPPORTED_OPERATOR_FAMILIES.map(family => [family, family]));
for (const token of ["DFFE", "DFFR", "DFFS", "DFFRS", "DFFSR", "DFFSRE", "ADFF", "ADFFE", "ADFFR", "ADFFS", "ADFFRS", "ADFFSR", "SDFF", "SDFFE", "SDFFCE", "SDFFR", "SDFFS", "SDFFRS", "ADFFR_PN", "ADFFR_PP", "ADFFR_NP", "ADFFR_NN"]) tokens.set(token, "DFF");
for (const token of ["DLATCH", "ADLATCH"]) tokens.set(token, "LATCH");

// The frozen projection predates the full operator vocabulary. In current
// graphs a complete token takes precedence over embedded gate fragments.
const LEGACY_CORE = /LOGIC_NOT|(?:SDFF|ADFF|DFF)[RS]*(?:_[PN]{1,2})?|AOI\d*|OAI\d*|AO\d+|OA\d+|XNOR\d*|XNR\d*|XOR\d*|NAND\d*|NOR\d*|AND\d*|OR\d*|CKND\d*|ND\d+|NR\d+|CKINV\d*|INV\d*|NOT\d*|BUFF?\d*|(?:^|(?<=[_$]))PMUX\d*(?=_|$)|MUX\d*|MXI?\d+|EQ|(?:^|(?<=_))(?:ADDF|HADD|ADD|FA|HA)\d*(?=_?X|_|$)/g;
const gateCore = /LOGIC_NOT|(?:SDFF|ADFF|DFF)[RS]*(?:_[PN]{1,2}(?=_|$))?|AOI\d*|OAI\d*|AO\d+|OA\d+|XNOR\d*|XNR\d*|XOR\d*|NAND\d*|NOR\d*|AND\d*|OR\d*|CKND\d*|ND\d+|NR\d+|CKINV\d*|INV\d*|NOT\d*|BUFF?\d*|PMUX\d*|MUX\d*|MXI?\d+|EQ/;
const operatorCore = [...tokens.keys(), "ADDF", "HADD"].sort((a, b) => b.length - a.length).join("|");
const CORE_PATTERN = new RegExp(
  "(?:^|(?<=_))(" + operatorCore + ")\\d*(?=_|X[1-9]\\d*(?:_|$)|$)|" + gateCore.source, "g");
const operatorSuffix = /^(?:_?X[1-9]\d*|_GATE|_CELL)?$/;
const FAMILY_KINDS = Object.freeze({ SDFF: "dff", ADFF: "dff", DFF: "dff", XNOR: "xnor", XNR: "xnor",
  XOR: "xor", NAND: "nand", NOR: "nor", AND: "and", OR: "or", CKND: "nand", ND: "nand", NR: "nor",
  CKINV: "inv", INV: "inv", NOT: "inv", BUF: "buf", BUFF: "buf", MUX: "mux", PMUX: "pmux", MX: "mux", MXI: "mux",
  AOI: "aoi", OAI: "oai", AO: "ao", OA: "oa", FA: "fa", ADDF: "fa", HA: "ha", HADD: "ha",
  ADD: "adder", EQ: "eq", LOGIC_NOT: "logic_not" });
const EXTENDED_FAMILIES = new Set(["AOI", "OAI", "AO", "OA", "FA", "ADDF", "HA", "HADD", "ADD", "EQ", "LOGIC_NOT"]);
const COMPOUND_INPUTS = Object.freeze({
  AOI21: ["A", "B1", "B2"], AOI211: ["A", "B", "C1", "C2"], AOI22: ["A1", "A2", "B1", "B2"],
  AOI221: ["A", "B1", "B2", "C1", "C2"], AOI222: ["A1", "A2", "B1", "B2", "C1", "C2"],
  OAI21: ["A", "B1", "B2"], OAI211: ["A", "B", "C1", "C2"], OAI22: ["A1", "A2", "B1", "B2"],
  OAI221: ["A", "B1", "B2", "C1", "C2"], OAI33: ["A1", "A2", "A3", "B1", "B2", "B3"]
});
const ARITHMETIC_PIN_TEMPLATES = Object.freeze({
  fa: [
    { inputs: ["A", "B", "CI"], outputs: ["S", "CO"] },
    { inputs: ["A", "B", "C"], outputs: ["YS", "YC"] }
  ],
  ha: [
    { inputs: ["A", "B"], outputs: ["S", "CO"] },
    { inputs: ["A", "B"], outputs: ["YS", "YC"] }
  ]
});

export function operatorCellKind(type, family, source) {
  const candidateKind = FAMILY_KINDS[family] || "operator";
  return namingResult({ version: CELL_NAMING_VERSION, originalType: type, family, operatorFamily: family,
    candidateKind, status: "candidate", interface: "unverified", semanticConfidence: "unknown", matchSource: source });
}

export function inferCellKind(cellType, context = null, { preserveLegacyKinds = false, namespace = "", allowOperators = true } = {}) {
  const originalType = String(cellType || "");
  const base = { version: preserveLegacyKinds ? 2 : CELL_NAMING_VERSION, originalType, interface: "unverified", semanticConfidence: "unknown" };
  if (originalType.length > 4096) return namingResult({ ...base, status: "budget-exceeded" });
  // ASCII folding preserves offsets into canonical escaped identifiers.
  const type = originalType.replace(/[a-z]/g, (letter) => letter.toUpperCase());
  const rtlil = !preserveLegacyKinds && originalType.startsWith("$");
  const standard = rtlil && getYosysOperatorType(originalType);
  if (rtlil && !standard && !/^\$_[A-Z0-9_]+_$/.test(originalType)) return namingResult({ ...base, status: "unknown" });
  const offset = standard ? 1 : namespace.length;
  const matches = [];
  for (const match of type.slice(offset).matchAll(preserveLegacyKinds ? LEGACY_CORE : CORE_PATTERN)) {
    const legacyOffset = preserveLegacyKinds && match[0].startsWith("PMUX") ? 1 : 0;
    const core = match[0].slice(legacyOffset), start = offset + match.index + legacyOffset, end = start + core.length;
    const token = match[1] || core.replace(/\d+$/, "");
    const family = /^(SDFF|ADFF|DFF)/.exec(token)?.[1] || token;
    if (preserveLegacyKinds && ["AO", "OA"].includes(family)) continue;
    if (matches.length === 32) return namingResult({ ...base, status: "budget-exceeded" });
    const terminal = operatorSuffix.test(type.slice(end));
    const complete = !preserveLegacyKinds && (start === offset || type[start - 1] === "_") &&
      (type[end] === "_" || terminal);
    // MUX and PMUX are also ordinary gates. Their pin shape must still be
    // checked when a user restricts optional operator recognition.
    const operatorFamily = complete && (namespace || terminal) &&
      (allowOperators || family === "MUX" || family === "PMUX") ? tokens.get(token) : null;
    const candidateKind = preserveLegacyKinds && EXTENDED_FAMILIES.has(family) ? "blackbox"
      : FAMILY_KINDS[family] || (operatorFamily ? "operator" : "blackbox");
    matches.push({ core, family, start, end, candidateKind, complete, ...(operatorFamily ? { operatorFamily } : {}) });
  }
  if (!matches.length) return namingResult({ ...base, status: "unknown" });
  const candidates = matches.some(match => match.complete) ? matches.filter(match => match.complete) : matches;
  const first = candidates[0];
  if (candidates.some(match => match.core !== first.core)) {
    return namingResult({ ...base, status: "ambiguous", candidates });
  }
  // Filter after ranking so excluding a complete operator cannot resurrect
  // a weak gate fragment from its wrapper, e.g. OR in WORD_SUB.
  if ((!allowOperators && !FAMILY_KINDS[first.family]) || (namespace && !first.complete && !preserveLegacyKinds)) {
    return namingResult({ ...base, status: "unknown" });
  }
  const suffix = type.slice(first.end);
  const indexedFamily = ["AND", "OR", "AOI", "OAI", "AO", "OA"].includes(first.family);
  const convention = originalType === type && candidates.length === 1 && first.start === 0 && (indexedFamily
    ? /^_X[1-9]\d*$/.test(suffix) : /^(?:_?X[1-9]\d*)?$/.test(suffix));
  const naming = { ...base, ...first, status: "candidate", convention, semanticConfidence: "heuristic" };
  const candidate = namingResult(naming);
  return context ? validateCellCandidate(candidate, context) : candidate;
}

// Width-aware operator profiles own vector constraints. Scalar gates and
// type-only editor suggestions use the structural interface templates below.
export function validateCellCandidate(candidate, context, operator = null) {
  if (candidate.naming?.status !== "candidate") return candidate;
  const naming = { ...candidate.naming };
  // There is no scalar substitute for the packed A/Y, B and S width checks.
  const missingPackedProfile = naming.candidateKind === "pmux" && !operator?.semanticProfileId;
  if (operator?.interfaceStatus === "mismatch" || missingPackedProfile) {
    naming.status = "interface-mismatch";
    naming.interface = "incompatible";
  } else if (operator?.interfaceStatus === "verified" || operator?.packedInterfaceVerified) {
    naming.interface = "compatible";
    if (operator.family === "MUX" || operator.family === "PMUX") {
      const data = operator.ports.filter(port => port.role === "data");
      const dataWidth = operator.ports.find(port => port.role === "result")?.actualWidth;
      const selectWidth = operator.ports.reduce((sum, port) => port.role === "select" ? sum + port.actualWidth : sum, 0);
      naming.operatorInterface = operator.family === "PMUX" ? { profileId: "packed-pmux", dataWidth, selectWidth }
        : { profileId: data.length === 2 ? "op-mux-2to1" : "binary-mux", dataInputs: data.length, dataWidth, selectWidth };
      if (operator.family === "MUX") naming.semanticConfidence = "supported-convention";
    }
  } else if (operator && naming.candidateKind !== "mux") {
    naming.interface = "unverified";
  } else {
    naming.interface = verifyInterface(naming, context) ? "compatible" : "incompatible";
    if (naming.interface === "incompatible") naming.status = "interface-mismatch";
    else if (!operator && (naming.convention || (naming.version !== 2 && compoundInputTemplates(naming).length)) &&
        verifyConventionInterface(naming, context)) naming.semanticConfidence = "supported-convention";
  }
  return namingResult(naming);
}

function namingResult(naming) {
  const accepted = naming.status === "candidate";
  return { kind: accepted ? naming.candidateKind : "blackbox", source: accepted ? "rule" : "unknown", naming };
}

export function inferPinDirection(pinName, cellType = "", inferred = null) {
  const pin = pinName.toUpperCase();
  const kind = inferred || inferCellKind(cellType);
  if (kind.kind === "dff" && ["CLOCKED_ON", "NEXT_STATE", "CLEAR"].includes(pin)) {
    return { direction: "input", source: "cell-rule" };
  }
  if ((kind.kind === "mux" || kind.kind === "pmux") && isMuxSelectPinName(pin)) {
    return {
      direction: "input",
      source: "cell-rule",
      role: "select",
      side: "left"
    };
  }
  const arithmeticKind = ["fa", "ha"].includes(kind.kind) ? kind.kind
    : ["FA", "ADDF"].includes(kind.naming?.family) ? "fa"
      : ["HA", "HADD"].includes(kind.naming?.family) ? "ha" : null;
  const arithmeticOutput = ARITHMETIC_PIN_TEMPLATES[arithmeticKind]?.some((template) => template.outputs.includes(pin));
  if ((arithmeticOutput && ["S", "YS"].includes(pin)) ||
      (pin === "S" && ["ADD", "ADDF", "HADD"].includes(kind.naming?.family))) {
    return { direction: "output", source: "cell-rule", role: "sum" };
  }
  if (arithmeticOutput && pin === "YC") return { direction: "output", source: "cell-rule" };
  if (OUTPUT_PINS.has(pin)) {
    return { direction: "output", source: "rule" };
  }
  return { direction: "input", source: "fallback" };
}

export function ensureFallbackCellPinDirections(pinDirections) {
  const directions = Object.fromEntries(Object.entries(pinDirections || {}).map(([pin, rule]) => [
    pin,
    { ...rule }
  ]));
  const entries = Object.entries(directions)
    .sort(([left], [right]) => comparePinNames(left, right));
  if (entries.length === 0) return directions;

  if (entries.length === 1) {
    const [pin, rule] = entries[0];
    if (!isFallbackDirection(rule)) return directions;
    directions[pin] = {
      ...rule,
      direction: "inout",
      source: "fallback-guarantee"
    };
    return directions;
  }

  const hasInput = entries.some(([, rule]) => isInputDirection(rule.direction));
  const hasOutput = entries.some(([, rule]) => isOutputDirection(rule.direction));
  const fallbackEntries = entries.filter(([, rule]) => isFallbackDirection(rule));

  if (!hasOutput) {
    const candidate = fallbackEntries.at(-1);
    if (candidate) {
      const [pin, rule] = candidate;
      directions[pin] = {
        ...rule,
        direction: "output",
        source: "fallback-guarantee"
      };
    }
  }

  if (!hasInput) {
    const candidate = fallbackEntries.find(([pin]) => directions[pin]?.direction !== "output");
    if (candidate) {
      const [pin, rule] = candidate;
      directions[pin] = {
        ...rule,
        direction: "input",
        source: "fallback-guarantee"
      };
    }
  }

  return directions;
}

export function isInvertingOutputGate(gateKind) {
  return INVERTING_OUTPUT_GATES.has(gateKind);
}

function isInputDirection(direction) {
  return direction === "input" || direction === "inout";
}

function isOutputDirection(direction) {
  return direction === "output" || direction === "inout";
}

function isFallbackDirection(rule) {
  return rule?.direction === "unknown" || rule?.source === "fallback";
}

function comparePinNames(left, right) {
  const a = String(left).replace(/^\\/, "");
  const b = String(right).replace(/^\\/, "");
  return a < b ? -1 : a > b ? 1 : 0;
}

// The naming rule and operator profile must agree on the formal ports before
// either uses the widths of their actual connections.
export function matchMuxPorts(family, ports) {
  const selects = ports.filter(port => port.role === "select" || isMuxSelectPinName(port.name));
  const outputs = ports.filter(port => ["Y", "Z", "ZN"].includes(port.name));
  if (!selects.length || outputs.length !== 1 || selects.includes(outputs[0])) return null;
  const controls = new Set(selects.map(port => port.name));
  if (selects.length > 1) {
    const base = controls.has("S0") ? 0 : 1;
    if (family !== "MUX" || !selects.every((_, index) => controls.has("S" + (base + index)))) return null;
  }
  const names = ports.filter(port => !controls.has(port.name) && port !== outputs[0]).map(port => port.name);
  const data = new Set(names);
  if (data.size !== names.length || data.size < 2) return null;
  const layout = { selects: [...controls], output: outputs[0].name };
  if (family === "PMUX") return data.size === 2 && data.has("A") && data.has("B") ? { ...layout, data: ["A", "B"] } : null;
  if (data.size <= 8 && names.every((_, index) => data.has(String.fromCharCode(65 + index)))) {
    return { ...layout, data: names.sort() };
  }
  for (const prefix of ["A", "D", "I"]) {
    const base = data.has(prefix + "0") ? 0 : 1;
    const ordered = names.map((_, index) => prefix + (base + index));
    if (ordered.every(name => data.has(name))) return { ...layout, data: ordered };
  }
  return null;
}

function isOpenPin(pin) {
  return !pin.connection && !pin.reference && pin.net === "";
}

function verifyInterface(naming, { pins = [], pinDirections = {}, netRanges = null }) {
  // Legacy and general operator descriptions assert no scalar Boolean
  // operation or dependency for these interfaces.
  if (naming.candidateKind === "blackbox" && !COMPOUND_INPUTS[naming.core]) return true;
  if (["adder", "eq", "logic_not"].includes(naming.candidateKind)) return true;
  if (naming.candidateKind === "operator") return false;
  const names = new Set(), inputs = [], outputs = [];
  for (const pin of pins) {
    const name = pin.pin;
    const direction = pinDirections[pin.pinDisplayName || name]?.direction;
    if (names.has(name) || !["input", "output"].includes(direction)) return false;
    names.add(name);
    // A mapped cell may leave an unused output open. An open input still lacks
    // the scalar evidence needed to verify the interface.
    const openOutput = direction === "output" && isOpenPin(pin);
    if (!openOutput && !hasScalarConnection(pin, netRanges)) return false;
    (direction === "input" ? inputs : outputs).push(name.toUpperCase());
  }
  if (naming.candidateKind === "dff") {
    return outputs.length > 0 && outputs.every((pin) => ["Q", "QN"].includes(pin)) &&
      inputs.some((pin) => ["D", "DATA", "NEXT_STATE"].includes(pin));
  }
  if (["fa", "ha"].includes(naming.candidateKind)) {
    return ARITHMETIC_PIN_TEMPLATES[naming.candidateKind].some((template) =>
      inputs.length === template.inputs.length && template.inputs.every((pin) => inputs.includes(pin)) &&
      outputs.length > 0 && outputs.every((pin) => template.outputs.includes(pin)));
  }
  if (outputs.length !== 1 || !["Z", "ZN", "Y"].includes(outputs[0])) return false;
  if (["ao", "oa", "aoi", "oai"].includes(naming.candidateKind)) {
    return compoundInputTemplates(naming).some((expected) => inputs.length === expected.length && expected.every((pin) => inputs.includes(pin)));
  }
  const inputNames = new Set(inputs), expected = COMPOUND_INPUTS[naming.core];
  if (expected) return inputs.length === expected.length && expected.every((pin) => inputNames.has(pin));
  const arity = Number(/\d+$/.exec(naming.core)?.[0]);
  if (naming.candidateKind === "mux") {
    const selects = inputs.filter((pin) => MUX_SELECT_PINS.test(pin));
    const dataCount = inputs.length - selects.length;
    return dataCount >= 2 && selects.length === Math.ceil(Math.log2(dataCount)) && (!arity || dataCount === arity);
  }
  if (["buf", "inv"].includes(naming.candidateKind)) return inputs.length === 1;
  if (inputs.length < 2 || (arity && inputs.length !== arity)) return false;
  // The supported AND/OR drive convention has a precise numbered interface.
  if (naming.convention && ["AND", "OR"].includes(naming.family) && arity) {
    return inputs.every((pin, index) => inputNames.has("A" + (index + 1)));
  }
  return true;
}

function verifyConventionInterface(naming, { pins = [], pinDirections = {} }) {
  // Case-folded pin hints do not turn distinct Verilog interfaces into proof.
  if (pins.some((pin) => pin.pin !== pin.pin.toUpperCase())) return false;
  if (["ao", "oa", "aoi", "oai", "fa", "ha"].includes(naming.candidateKind)) return true;
  if (COMPOUND_INPUTS[naming.core]) return true; // Its exact template was checked above.
  if (["dff", "blackbox", "adder", "eq", "logic_not"].includes(naming.candidateKind)) return false;
  const inputs = pins.filter((pin) => pinDirections[pin.pinDisplayName || pin.pin]?.direction === "input").map((pin) => pin.pin);
  const names = new Set(inputs);
  if (["buf", "inv"].includes(naming.candidateKind)) return inputs.length === 1 && ["A", "I", "IN"].includes(inputs[0]);
  const matches = (expected) => expected.length === names.size && expected.every((pin) => names.has(pin));
  if (naming.candidateKind === "mux") {
    const data = inputs.filter((pin) => !MUX_SELECT_PINS.test(pin));
    if (data.length < 2 || !Number.isInteger(Math.log2(data.length))) return false;
    const selectPins = inputs.filter((pin) => MUX_SELECT_PINS.test(pin));
    return ["A", "D", "I"].some((prefix) => matches([
      ...Array.from({ length: data.length }, (_, index) => prefix + index), ...selectPins
    ])) || (data.length === 2 && matches(["A", "B", ...selectPins]));
  }
  if (inputs.length < 2) return false;
  return matches(Array.from({ length: inputs.length }, (_, index) => "A" + (index + 1))) ||
    matches(Array.from({ length: inputs.length }, (_, index) => "A" + index)) ||
    (inputs.length <= 26 && matches(Array.from({ length: inputs.length }, (_, index) => String.fromCharCode(65 + index))));
}

function compoundInputTemplates(naming) {
  if (!["ao", "oa", "aoi", "oai"].includes(naming.candidateKind)) return [];
  const digits = naming.core.slice(naming.family.length);
  // Two-level standard cells have bounded, explicitly grouped scalar inputs.
  if (!/^[1-4]{2,4}$/.test(digits) || !/[2-4]/.test(digits)) return [];
  const sizes = [...digits].map(Number);
  const grouped = [sizes, [...sizes].reverse()].flatMap((groups) => [false, true].map((numberSingles) =>
    groups.flatMap((size, index) => Array.from({ length: size }, (_, pin) =>
      String.fromCharCode(65 + index) + (size === 1 && !numberSingles ? "" : pin + 1)))));
  // Some libraries number groups; others name the same scalar interface A, B, C, ...
  const lettered = Array.from({ length: sizes.reduce((total, size) => total + size, 0) },
    (_, index) => String.fromCharCode(65 + index));
  return [...grouped, lettered];
}

function hasScalarConnection(pin, netRanges) {
  if (["concat", "unsupported"].includes(pin.connection?.kind)) return false;
  const reference = pin.connection?.kind === "reference" ? pin.connection : {
    name: pin.net, escaped: pin.escaped, literal: pin.netKind === "literal"
  };
  if (!reference.name) return false;
  const declared = netRanges?.get(reference.name);
  if (declared && (!Number.isSafeInteger(declared.msb) || declared.msb !== declared.lsb)) return false;
  if (reference.escaped) return true;
  if (reference.literal && !/^1'[sS]?[bBoOdDhH][0-9a-fA-FxXzZ?]$/.test(reference.name)) return false;
  const range = String(reference.name).match(/\[(-?\d+):(-?\d+)\]$/);
  return !range || (Number.isSafeInteger(Number(range[1])) && Number(range[1]) === Number(range[2]));
}
