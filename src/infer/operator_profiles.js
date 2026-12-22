import { inferCellKind, matchMuxPorts, operatorCellKind, OPERATOR_GROUPS, SUPPORTED_OPERATOR_FAMILIES } from "./defaultCellRules.js";
import { getYosysOperatorType, validateYosysOperator } from "./yosys_operator_profiles.js";

// A pure interface classifier. Callers resolve declarations, expressions and
// existing library/config semantics before using this optional naming profile.
export const OPERATOR_PROFILE_VERSION = 6;
export const OPERATOR_PROFILE_LIMITS = Object.freeze({ typeLength: 4096, pins: 256, aliases: 256, diagnostics: 32 });

export { SUPPORTED_OPERATOR_FAMILIES };
const { binary, comparisons, logical, unary, shifts } = OPERATOR_GROUPS;
const families = new Set(SUPPORTED_OPERATOR_FAMILIES);
const protectedSources = new Set(["module-definition", "user-config", "library", "builtin"]);
const symbols = Object.freeze({ ADD: "+", SUB: "−", MUL: "×", DIV: "/", MOD: "%", POW: "**", NEG: "−", POS: "+",
  AND: "&", OR: "|", XOR: "^", XNOR: "~^", NOT: "~", LOGIC_AND: "&&", LOGIC_OR: "||", LOGIC_NOT: "!",
  LT: "<", LE: "≤", GT: ">", GE: "≥", EQ: "==", NE: "!=", EQX: "===", NEX: "!==",
  REDUCE_AND: "reduce &", REDUCE_OR: "reduce |", REDUCE_XOR: "reduce ^", REDUCE_XNOR: "reduce ~^",
  REDUCE_NAND: "reduce ~&", REDUCE_NOR: "reduce ~|", REDUCE_BOOL: "reduce bool",
  SHL: "<<", SHR: ">>", SSHL: "<<<", SSHR: ">>>", MUX: "?:" });

export function getOperatorDisplaySymbol(family) { return Object.hasOwn(symbols, family) ? symbols[family] : family; }

const operatorPort = (name, role, direction = "input") => ({ name, role, direction });
// HDL Compiler for Verilog User Guide P-2019.03-SP2, Table 6, lists
// these exact synthetic types. Their A/B/Z interface must still match.
const knownGtechTypes = new Map(Object.entries({ ADD: "ADD", SUB: "SUB", MULT: "MUL", DIV: "DIV",
  LT: "LT", LEQ: "LE", GT: "GT", GEQ: "GE", EQ: "EQ", NE: "NE" }).flatMap(([name, family]) =>
  ["UNS", "TC"].map(encoding => {
    const type = `${name}_${encoding}_OP`;
    return [type, { id: `synopsys.${type}.v1`, family, provenance: "gtech", source: "synopsys-standard-synthetic-operator",
      ports: [operatorPort("A", "data"), operatorPort("B", "data"), operatorPort("Z", "result", "output")],
      checks: comparisons.includes(family) ? [{ kind: "constant", pin: "Z", width: 1 }] : [],
      properties: { signed: { value: encoding === "TC", source: "synopsys-standard-synthetic-operator" } } }];
  })));
// ASP-DAC 2018, Detecting Non-Functional Circuit Activity in SoC Designs,
// slide 8 shows the A/B/S/Z interface from an elaborated Verilog netlist.
knownGtechTypes.set("GTECH_MUX2", { id: "synopsys.GTECH_MUX2.v1", family: "MUX", provenance: "gtech", source: "synopsys-gtech-interface",
  ports: [operatorPort("A", "data"), operatorPort("B", "data"), operatorPort("S", "select"), operatorPort("Z", "result", "output")],
  checks: [{ kind: "constant", pin: "Z", width: 1 }],
  properties: { selectEncoding: { value: "binary", source: "synopsys-gtech-interface" } } });

export function operatorNamespace(type, namespaces) {
  let prefix = "";
  if (Array.isArray(namespaces) && namespaces.length <= OPERATOR_PROFILE_LIMITS.aliases) {
    for (const value of namespaces) {
      if (validTypeName(value) && value.length > prefix.length && type.startsWith(value)) prefix = value;
    }
  }
  return prefix;
}

export function getExactOperatorType(cellType, options) {
  const definitions = options?.definitions;
  const definition = definitions instanceof Map ? definitions.get(cellType) :
    Object.hasOwn(definitions || {}, cellType) ? definitions[cellType] : null;
  const aliases = Array.isArray(options?.aliases) && options.aliases.length <= OPERATOR_PROFILE_LIMITS.aliases
    ? options.aliases.filter(alias => alias?.type === cellType) : [];
  if (aliases.length > 1 || (aliases.length && definition?.family && definition.family !== aliases[0].family)) return { ambiguous: true };
  if (aliases.length) return { family: aliases[0].family, profile: definition ?? aliases[0].profile, source: "type-alias" };
  if (definition) return { family: definition.family, profile: definition, source: "type-definition" };
  const known = knownGtechTypes.get(cellType);
  return known ? { family: known.family, profile: known, source: "known-gtech-type", properties: known.properties } : getYosysOperatorType(cellType);
}

export function selectCellCandidate(type, options = {}, preserveLegacyKinds = false) {
  const exact = getExactOperatorType(type, options);
  const namespace = operatorNamespace(type, options?.namespaces);
  const allowOperators = options?.namespaces === undefined || Boolean(namespace);
  const candidate = exact?.ambiguous || (exact?.family && !families.has(exact.family))
    ? { kind: "blackbox", source: "unknown" }
    : exact?.family && !preserveLegacyKinds ? operatorCellKind(type, exact.family, exact.source)
      : inferCellKind(type, null, { preserveLegacyKinds, namespace, allowOperators });
  const family = exact?.family || candidate.naming?.operatorFamily;
  const ports = family && validProfile(exact?.profile, family) ? exact.profile.ports : [];
  return { candidate, exact, namespace, ports };
}

export function normalizeOperatorProfileConfig(value) {
  if (!isRecord(value) || Object.keys(value).some((key) => !["namespaces", "aliases", "definitions", "properties", "logicalConstants"].includes(key))) {
    throw new TypeError("Invalid operatorProfiles settings");
  }
  const { namespaces, aliases, definitions, properties, logicalConstants } = value;
  if (logicalConstants !== undefined && typeof logicalConstants !== "boolean") throw new TypeError("operatorProfiles.logicalConstants must be boolean");
  if (namespaces !== undefined && (!Array.isArray(namespaces) || namespaces.length > OPERATOR_PROFILE_LIMITS.aliases ||
    namespaces.some((prefix) => !validTypeName(prefix)) || new Set(namespaces).size !== namespaces.length)) {
    throw new TypeError("Invalid operator profile namespaces");
  }
  if (aliases !== undefined && (!Array.isArray(aliases) || aliases.length > OPERATOR_PROFILE_LIMITS.aliases ||
    aliases.some((alias) => !isRecord(alias) || !validTypeName(alias.type) || !families.has(alias.family) ||
      (alias.profile !== undefined && !validProfile(alias.profile, alias.family))) || new Set(aliases.map(({ type }) => type)).size !== aliases.length)) {
    throw new TypeError("Invalid operator profile aliases");
  }
  if (definitions !== undefined && (!isRecord(definitions) || Object.keys(definitions).length > OPERATOR_PROFILE_LIMITS.aliases ||
    Object.entries(definitions).some(([type, definition]) => !validTypeName(type) || !validProfile(definition, definition?.family)))) {
    throw new TypeError("Invalid operator profile definitions");
  }
  if (properties !== undefined && (!isRecord(properties) || Object.keys(properties).length > OPERATOR_PROFILE_LIMITS.aliases ||
    Object.entries(properties).some(([type, values]) => !validTypeName(type) || !isRecord(values) ||
      Object.keys(values).length > OPERATOR_PROFILE_LIMITS.pins || Object.entries(values).some(([name, evidence]) =>
        !isRecord(evidence) || !validTypeName(evidence.source) || !validProperty(name, evidence.value))))) {
    throw new TypeError("Invalid operator profile property evidence");
  }
  // Nested profiles may come from richer upstream archives. Keep only
  // validated interface evidence in the file IR and in saved settings.
  return {
    ...(namespaces && { namespaces: [...namespaces] }),
    ...(aliases && { aliases: aliases.map(({ type, family, profile }) => ({
      type, family, ...(profile && { profile: copyProfile(profile) })
    })) }),
    ...(definitions && { definitions: mapRecord(definitions, copyProfile) }),
    ...(properties && { properties: mapRecord(properties, values => mapRecord(values, copyEvidence)) }),
    ...(logicalConstants !== undefined && { logicalConstants })
  };
}

function mapRecord(record, copy) {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, copy(value, key)]));
}

function copyEvidence({ value, source }, key) {
  return { source, value: key === "slice" ? { offset: value.offset, origin: value.origin } : value };
}

function copyProfile({ id, source, family, provenance, ports, checks, requiredProperties }) {
  return {
    id, source, ...(family && { family }), ...(provenance && { provenance }),
    ports: ports.map(({ name, role, direction, optional, order }) => ({
      name, role, direction, ...(optional !== undefined && { optional }), ...(order !== undefined && { order })
    })),
    ...(checks && { checks: checks.map(({ kind, pin, pins, width }) => kind === "constant" ? { kind, pin, width }
      : { kind, ...(kind !== "equal" && { pin }), pins: [...pins] }) }),
    ...(requiredProperties && { requiredProperties: [...requiredProperties] })
  };
}

function isRecord(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function validTypeName(value) { return typeof value === "string" && value.length > 0 && value.length <= OPERATOR_PROFILE_LIMITS.typeLength; }

/**
 * input.pins: {name, displayName?, direction, directionSource?, actualWidth?,
 *   formalWidth?, actualSigned?, formalSigned?, span?, role?}[]
 * Widths are positive safe integers or null; no coercion or width expansion is
 * performed. A formal width takes precedence when checking an interface, but
 * is never manufactured from the actual connection width.
 *
 * options.namespaces: optional exact literal prefixes. aliases are
 * exact {type, family, profile?} entries, not regular expressions. An explicit
 * profile has {id, source, family?, provenance?:"gtech"|"premapped", ports:[{name,role,direction,optional?}],
 * checks?:[{kind:"equal",pins}|{kind:"constant",pin,width}|
 *   {kind:"product"|"sum",pin,pins}], requiredProperties?:string[]}.
 * Properties are {value,source} evidence records, never inferred from suffixes
 * or from the signedness of the caller's connected signals.
 */
export function resolveOperatorProfile(input, options = {}, selection = null) {
  const originalType = typeof (input?.cellType ?? input?.type) === "string" ? input.cellType ?? input.type : "";
  if (protectedSources.has(input?.semanticSource)) return { applicable: false, reason: "authoritative-semantics", originalType, diagnostics: [] };
  const diagnostics = [];
  const state = { mismatch: false, unknown: false, widthConflict: false, widthUnknown: false };
  const report = (code, reason, pin = null, detail = {}) => {
    if (diagnostics.length < OPERATOR_PROFILE_LIMITS.diagnostics) diagnostics.push({ code, severity: "warning", reason,
      cellType: originalType, ...(input?.instance ? { instance: input.instance } : {}),
      ...(input?.span ? { span: { ...input.span } } : {}), ...(pin ? { pin } : {}), ...detail });
  };
  const unknown = (reason, pin = null) => { state.unknown = true; report("operator-interface-unverified", reason, pin); };
  const mismatch = (reason, pin = null, detail = {}) => { state.mismatch = true; report("vector-interface-mismatch", reason, pin, detail); };
  const widthUnknown = (reason, pin = null) => { state.widthUnknown = true; state.unknown = true; report("width-unknown", reason, pin); };
  const widthMismatch = (reason, pin = null, detail = {}) => { state.widthConflict = true; mismatch(reason, pin, detail); };

  const aliases = options.aliases ?? [];
  const namespaces = options.namespaces ?? [];
  if (!Array.isArray(aliases) || aliases.length > OPERATOR_PROFILE_LIMITS.aliases || !Array.isArray(namespaces) ||
      namespaces.length > OPERATOR_PROFILE_LIMITS.aliases || namespaces.some(prefix => typeof prefix !== "string" || !prefix || prefix.length > OPERATOR_PROFILE_LIMITS.typeLength)) {
    report("operator-profile-invalid", "invalid-matching-configuration");
    return { applicable: false, reason: "configuration", originalType, diagnostics };
  }
  if (originalType.length > OPERATOR_PROFILE_LIMITS.typeLength) {
    report("operator-profile-budget", "cell-type-length");
    return unresolved(originalType, null, [], diagnostics, "budget");
  }
  const { candidate, exact: exactType, namespace: prefix } = selection || selectCellCandidate(originalType, options);
  const naming = candidate.naming || {};
  let family = null, match = null;
  const explicitProfile = options.profile ?? exactType?.profile;
  if (exactType?.ambiguous || exactType?.family) {
    if (exactType.ambiguous || !families.has(exactType.family)) report("operator-profile-invalid", "invalid-or-ambiguous-type-alias");
    else {
      family = exactType.family;
      match = { source: exactType.source, token: originalType, start: 0, end: originalType.length };
    }
  } else if (naming.operatorFamily) {
    family = naming.operatorFamily;
    match = { source: prefix ? "namespace" : "naming", ...(prefix ? { namespace: prefix } : {}),
      token: originalType.slice(naming.start, naming.end), start: naming.start, end: naming.end };
  } else if (naming.status === "ambiguous" && (options.namespaces === undefined || prefix)) {
    report("operator-family-ambiguous", "multiple-family-tokens");
  } else if (prefix || exactType) {
    report("operator-family-unknown", exactType ? "profile-family-required" : "unknown-operator-family");
  } else {
    return { applicable: false, reason: "outside-operator-namespace", originalType, diagnostics: [] };
  }
  if (!Array.isArray(input?.pins) || input.pins.length > OPERATOR_PROFILE_LIMITS.pins) {
    report("operator-profile-budget", Array.isArray(input?.pins) ? "pin-count" : "invalid-pins");
    return unresolved(originalType, family, [], diagnostics, "budget");
  }
  const ports = input.pins.map(pin => {
    const name = typeof pin?.name === "string" ? pin.name : "";
    const port = { name, displayName: typeof pin?.displayName === "string" ? pin.displayName : name,
      direction: ["input", "output", "inout"].includes(pin?.direction) ? pin.direction : "unknown",
      directionSource: typeof pin?.directionSource === "string" ? pin.directionSource : null,
      actualWidth: readWidth(pin?.actualWidth, "actual", name), formalWidth: readWidth(pin?.formalWidth, "formal", name),
      actualSigned: typeof pin?.actualSigned === "boolean" ? pin.actualSigned : null,
      formalSigned: typeof pin?.formalSigned === "boolean" ? pin.formalSigned : null,
      ...(pin?.span ? { span: { ...pin.span } } : {}),
      ...(typeof pin?.role === "string" && typeof pin?.roleSource === "string" ? { role: pin.role, roleSource: pin.roleSource } : {}) };
    return port;
  }).sort((a, b) => compareText(a.name, b.name));
  if (!family) return unresolved(originalType, null, ports, diagnostics, "unknown-family", state.widthConflict);
  const byName = new Map();
  for (const port of ports) {
    if (!port.name) mismatch("missing-pin-name");
    else if (byName.has(port.name)) mismatch("duplicate-pin", port.name);
    else byName.set(port.name, port);
    if (interfaceWidth(port) === null) widthUnknown("pin-width-unknown", port.name);
  }
  if (!ports.length) widthUnknown("interface-widths-unavailable");
  const yosys = exactType?.source === "known-yosys-type" ? validateYosysOperator(originalType, input.parameters) : null;
  for (const issue of yosys?.issues || []) (issue.mismatch ? mismatch : unknown)(issue.reason);
  const properties = readProperties({ ...exactType?.properties, ...yosys?.properties, ...input.properties });
  let profile = explicitProfile ?? defaultProfile(family, ports);
  if (!validProfile(profile, family)) {
    unknown(explicitProfile ? "invalid-profile-definition" : "profile-evidence-required");
    profile = null;
  }
  let packedInterfaceVerified = false;
  if (profile) {
    const definitions = new Map(profile.ports.map(port => [port.name, port]));
    for (const definition of profile.ports) if (!definition.optional && !byName.has(definition.name)) mismatch("missing-required-pin", definition.name);
    for (const port of ports) {
      const definition = definitions.get(port.name);
      if (!definition) { mismatch("unexpected-pin", port.name); continue; }
      port.expectedRole = definition.role;
      if (port.role !== undefined && port.role !== definition.role) mismatch("pin-role-conflict", port.name, { expected: definition.role, actual: port.role });
      else { port.role = definition.role; port.roleSource ||= profile.source; }
      if (definition.order !== undefined) port.order = definition.order;
      port.expectedDirection = definition.direction;
      if (port.direction === "unknown") unknown("pin-direction-unknown", port.name);
      else if (port.direction !== definition.direction) mismatch("pin-direction-conflict", port.name, { expected: definition.direction, actual: port.direction });
    }
    for (const check of profile.checks || []) checkWidths(check);
    for (const check of yosys?.checks || []) checkWidths(check);
    // Encoding/order evidence is independent of the packed A/B/S/Y shape.
    if (family === "PMUX" && !state.mismatch) {
      const byRole = new Map(ports.map(port => [port.role, port]));
      const a = byRole.get("default-data"), b = byRole.get("packed-data");
      const s = byRole.get("select"), y = byRole.get("result");
      if (ports.length !== 4 || !a || !b || !s || !y) unknown("packed-mux-roles-required");
      else if (y.direction === "input" || [a, b, s].some(port => port.direction === "output")) mismatch("packed-mux-direction");
      else {
        checkWidths({ kind: "equal", pins: [a.name, y.name] });
        checkWidths({ kind: "product", pin: b.name, pins: [a.name, s.name] });
        packedInterfaceVerified = !state.unknown && !state.mismatch;
        if (properties.selectEncoding?.value === "binary") mismatch("invalid-packed-mux-encoding");
      }
    }
    const required = new Set(profile.requiredProperties || []);
    if (family === "PMUX" || family === "SELECTOR") {
      required.add("selectEncoding");
      if (properties.selectEncoding?.value === "priority") required.add("priorityOrder");
      if (family === "PMUX" && ports.some(port => port.role === "packed-data")) required.add("branchOrder");
    }
    if (["FA", "HA"].includes(family) && ports.some(port => interfaceWidth(port) > 1)) required.add("adderTopology");
    if (family === "SLICE") required.add("slice");
    if (family === "TRIBUF" || family === "LATCH" || ports.some(port => port.role === "enable")) required.add("enablePolarity");
    if (family === "DFF") required.add("clockEdge");
    if (ports.some(port => port.role === "reset")) for (const property of ["resetKind", "resetPolarity", "resetValue"]) required.add(property);
    if (ports.some(port => port.role === "set")) required.add("setPolarity");
    for (const property of required) if (!Object.hasOwn(properties, property)) unknown("property-evidence-required:" + property);
    if (family === "MUX") checkMux();
    if (family === "SELECTOR") checkSelector();
    if (family === "SLICE" && Object.hasOwn(properties, "slice")) checkSlice(properties.slice.value);
  }
  const interfaceStatus = state.mismatch ? "mismatch" : state.unknown ? "unknown" : "verified";
  const provenance = interfaceStatus !== "verified" ? "candidate" :
    (profile === exactType?.profile ? profile.provenance : null) || (family === "MUX" ? "gate" : "operator-profile");
  return { applicable: true, recognized: true, version: OPERATOR_PROFILE_VERSION, originalType, family, provenance,
    ...(input.span ? { span: { ...input.span } } : {}),
    ...(packedInterfaceVerified ? { packedInterfaceVerified } : {}),
    op: family.toLowerCase(), symbol: getOperatorDisplaySymbol(family), cellClass: provenance === "gate" ? "gate" : "operator", match,
    semanticProfileId: profile?.id || null, profileSource: profile?.source || null, interfaceStatus,
    widthStatus: state.widthConflict ? "conflict" : state.widthUnknown ? "unknown" : "known",
    semanticConfidence: interfaceStatus === "verified" ? "interface-verified" : "unverified",
    ...(yosys && yosys.combinational !== undefined && interfaceStatus === "verified"
      ? { analysisSemantics: yosys.combinational ? "combinational" : "sequential" } : {}),
    signed: Object.hasOwn(properties, "signed") ? properties.signed.value : null,
    properties, ports, diagnostics };

  function readWidth(value, boundary, pin) {
    if (value === undefined || value === null) return null;
    if (Number.isSafeInteger(value) && value > 0) return value;
    widthMismatch("invalid-" + boundary + "-width", pin);
    return null;
  }
  function readProperties(values) {
    const result = {};
    if (!values || typeof values !== "object" || Array.isArray(values)) return result;
    for (const name of ["signed", "clockEdge", "enablePolarity", "resetPolarity", "setPolarity", "resetKind", "resetValue", "selectEncoding", "priorityOrder", "branchOrder", "slice", "adderTopology"]) {
      if (!Object.hasOwn(values, name)) continue;
      const evidence = values[name];
      if (!evidence || typeof evidence.source !== "string" || !evidence.source || !validProperty(name, evidence.value)) {
        unknown("invalid-property-evidence:" + name); continue;
      }
      result[name] = { value: name === "slice" ? { offset: evidence.value.offset, origin: evidence.value.origin } : evidence.value, source: evidence.source };
    }
    return result;
  }
  function checkWidths(check) {
    const names = check.kind === "constant" ? [check.pin] : check.pins;
    const values = names.map(name => interfaceWidth(byName.get(name)));
    if (values.some(value => value === null)) { widthUnknown("width-constraint-unresolved", check.pin); return; }
    if (check.kind === "equal") {
      if (values.some(value => value !== values[0])) widthMismatch("equal-width-required", names.join(","));
      return;
    }
    const target = interfaceWidth(byName.get(check.pin));
    if (target === null) { widthUnknown("width-constraint-unresolved", check.pin); return; }
    const expected = check.kind === "constant" ? check.width : values.reduce((total, value) => check.kind === "product" ? total * value : total + value, check.kind === "product" ? 1 : 0);
    if (!Number.isSafeInteger(expected)) widthMismatch("width-constraint-overflow", check.pin);
    else if (target !== expected) widthMismatch("width-constraint-conflict", check.pin, { expected, actual: target });
  }
  function checkMux() {
    const data = ports.filter(port => port.role === "data"), select = ports.filter(port => port.role === "select"), output = ports.filter(port => port.role === "result");
    if (data.length < 2 || !select.length || output.length !== 1 || data.length + select.length + 1 !== ports.length) { unknown("mux-arity-unverified"); return; }
    // Arity comes from the explicit interface, never the number of bits or the
    // digits in a type name. Unknown/conflicting directions cannot certify it.
    if (data.some(port => port.direction !== "input") || select.some(port => port.direction !== "input") || output[0].direction !== "output") return;
    // A scalar gate's fan-in suffix is binding. A word operator can use a
    // width suffix instead, so its branch count comes from the actual ports.
    const arity = !explicitProfile && Number(/\d+$/.exec(naming.core)?.[0]);
    if (arity && data.length !== arity && [...data, output[0]].every(port => interfaceWidth(port) === 1)) {
      mismatch("mux-data-count", null, { expected: arity, actual: data.length });
    }
    checkWidths({ kind: "equal", pins: [...data.map(port => port.name), output[0].name] });
    const width = Math.ceil(Math.log2(data.length));
    if (select.length === 1) checkWidths({ kind: "constant", pin: select[0].name, width });
    else {
      if (select.length !== width) widthMismatch("selector-width-conflict", select.map(port => port.name).join(","), { expected: width, actual: select.length });
      for (const control of select) checkWidths({ kind: "constant", pin: control.name, width: 1 });
    }
  }
  function checkSelector() {
    const data = ports.filter(port => port.role === "data"), select = ports.filter(port => port.role === "select");
    const output = ports.filter(port => port.role === "result");
    const defaults = ports.filter(port => port.role === "default-data");
    if (data.length < 2 || !select.length || output.length !== 1 || defaults.length > 1 ||
        data.length + select.length + defaults.length + output.length !== ports.length) {
      unknown("selector-arity-unverified"); return;
    }
    if ([...data, ...select, ...defaults].some(port => port.direction !== "input") || output[0].direction !== "output") return;
    checkWidths({ kind: "equal", pins: [...data, ...defaults, ...output].map(port => port.name) });
    const selectWidths = select.map(interfaceWidth);
    const encoding = properties.selectEncoding?.value;
    if (!encoding || selectWidths.includes(null)) return;
    const expected = encoding === "binary" ? Math.ceil(Math.log2(data.length)) : data.length;
    const actual = selectWidths.reduce((sum, width) => sum + width, 0);
    if (actual !== expected) widthMismatch("selector-width-conflict", select.map(port => port.name).join(","), { expected, actual });
  }
  function checkSlice(value) {
    const data = ports.find(port => port.role === "data"), result = ports.find(port => port.role === "result");
    const from = interfaceWidth(data), width = interfaceWidth(result);
    if (from === null || width === null) return;
    if (!Number.isSafeInteger(value.offset + width) || value.offset + width > from) widthMismatch("slice-out-of-range", result?.name);
  }
}

function unresolved(originalType, family, ports, diagnostics, reason, widthConflict = false) {
  return { applicable: true, recognized: Boolean(family), version: OPERATOR_PROFILE_VERSION, originalType, family, provenance: "candidate",
    op: family?.toLowerCase() || null, symbol: family ? getOperatorDisplaySymbol(family) : null,
    cellClass: family ? "operator" : "blackbox", semanticProfileId: null,
    interfaceStatus: "unknown", widthStatus: widthConflict ? "conflict" : ports.length && ports.every(port => interfaceWidth(port) !== null) ? "known" : "unknown",
    semanticConfidence: "unverified", reason, ports, diagnostics };
}

function defaultProfile(family, ports) {
  const pin = (name, role, direction = "input", optional = false) => ({ name, role, direction, optional });
  const data = names => names.map((name, order) => ({ ...pin(name, "data"), order }));
  const base = { id: "generic." + family.toLowerCase() + ".v1", source: "builtin-operator-profile", checks: [], requiredProperties: [] };
  if (binary.includes(family) || comparisons.includes(family) || logical.includes(family) || shifts.includes(family)) {
    const result = { ...base, ports: [pin("A", "data"), pin("B", shifts.includes(family) ? "shift" : "data"), pin("Y", "result", "output")] };
    if (comparisons.includes(family) || logical.includes(family)) result.checks = [{ kind: "constant", pin: "Y", width: 1 }];
    return result;
  }
  if (unary.includes(family)) return { ...base, ports: [pin("A", "data"), pin("Y", "result", "output")],
    checks: family === "LOGIC_NOT" || family.startsWith("REDUCE_") ? [{ kind: "constant", pin: "Y", width: 1 }] : [] };
  if (family === "MUX" || family === "PMUX") {
    const layout = matchMuxPorts(family, ports);
    if (!layout) return null;
    const controls = [...layout.selects.map(name => pin(name, "select")), pin(layout.output, "result", "output")];
    if (family === "MUX") return { ...base, ports: [...data(layout.data), ...controls] };
    // The packed shape does not establish one-hot vs priority or branch order.
    return { ...base, ports: [pin("A", "default-data"), pin("B", "packed-data"), ...controls] };
  }
  if (family === "FA" || family === "HA") {
    if (ports.some(port => interfaceWidth(port) !== null && interfaceWidth(port) !== 1)) return null;
    const inputs = family === "FA" ? [...data(["A", "B"]), pin("CI", "carry-in")] : data(["A", "B"]);
    const definitions = [...inputs, pin("S", "sum", "output"), pin("CO", "carry", "output")];
    return { ...base, ports: definitions, checks: definitions.map(port => ({ kind: "constant", pin: port.name, width: 1 })) };
  }
  if (family === "TRIBUF") return { ...base, ports: [pin("A", "data"), pin("EN", "enable"), pin("Y", "result", "output")],
    checks: [{ kind: "equal", pins: ["A", "Y"] }, { kind: "constant", pin: "EN", width: 1 }], requiredProperties: ["enablePolarity"] };
  if (family === "SLICE") return { ...base, ports: [pin("A", "data"), pin("Y", "result", "output")], requiredProperties: ["slice"] };
  if (family === "DFF" || family === "LATCH") {
    const names = new Set(ports.map(port => port.name));
    const choose = candidates => candidates.find(name => names.has(name)) || candidates[0];
    const input = choose(["D", "next_state", "DATA"]);
    const control = choose(family === "DFF" ? ["CLK", "CK", "clocked_on"] : ["EN", "E", "G"]);
    const definitions = [pin(input, "data"), pin(control, family === "DFF" ? "clock" : "enable"), pin("Q", "result", "output"), pin("QN", "inverted-result", "output", true)];
    for (const name of ["clear", "RST", "RN", "reset"]) if (names.has(name)) definitions.push(pin(name, "reset"));
    for (const name of ["set", "SET", "SN"]) if (names.has(name)) definitions.push(pin(name, "set"));
    if (family === "DFF") for (const name of ["EN", "E"]) if (names.has(name)) definitions.push(pin(name, "enable"));
    const checks = [{ kind: "equal", pins: [input, "Q"] }, { kind: "constant", pin: control, width: 1 }];
    if (names.has("QN")) checks.push({ kind: "equal", pins: ["Q", "QN"] });
    for (const port of definitions.filter(port => ["reset", "set", "enable"].includes(port.role))) checks.push({ kind: "constant", pin: port.name, width: 1 });
    return { ...base, ports: definitions, checks, requiredProperties: [family === "DFF" ? "clockEdge" : "enablePolarity"] };
  }
  // Vector adder topology and ADDC/TADD interfaces require an
  // explicit declared profile. Merely containing the family token is not proof.
  return null;
}

function validProfile(profile, family) {
  if (!profile || typeof profile.id !== "string" || !profile.id || typeof profile.source !== "string" || !profile.source ||
      (profile.provenance !== undefined && !["gtech", "premapped"].includes(profile.provenance)) ||
      (profile.family !== undefined && (!families.has(profile.family) || profile.family !== family)) ||
      !Array.isArray(profile.ports) || !profile.ports.length || profile.ports.length > OPERATOR_PROFILE_LIMITS.pins) return false;
  const names = new Set();
  for (const port of profile.ports) {
    if (!port || typeof port.name !== "string" || !port.name || names.has(port.name) || typeof port.role !== "string" || !port.role || !["input", "output", "inout"].includes(port.direction) ||
        (port.optional !== undefined && typeof port.optional !== "boolean") ||
        (port.order !== undefined && (!Number.isSafeInteger(port.order) || port.order < 0 || port.order >= OPERATOR_PROFILE_LIMITS.pins))) return false;
    names.add(port.name);
  }
  if (!profile.ports.some(port => port.direction === "input") || !profile.ports.some(port => port.direction === "output")) return false;
  if (profile.requiredProperties !== undefined && (!Array.isArray(profile.requiredProperties) || profile.requiredProperties.length > OPERATOR_PROFILE_LIMITS.pins || profile.requiredProperties.some(name => typeof name !== "string" || !name))) return false;
  if (profile.checks !== undefined && (!Array.isArray(profile.checks) || profile.checks.length > OPERATOR_PROFILE_LIMITS.pins)) return false;
  return (profile.checks || []).every(check => check && (check.kind === "equal" ? Array.isArray(check.pins) && check.pins.length >= 2 && check.pins.length <= OPERATOR_PROFILE_LIMITS.pins && check.pins.every(name => names.has(name))
    : check.kind === "constant" ? names.has(check.pin) && Number.isSafeInteger(check.width) && check.width > 0
      : ["product", "sum"].includes(check.kind) && names.has(check.pin) && Array.isArray(check.pins) && check.pins.length > 0 && check.pins.length <= OPERATOR_PROFILE_LIMITS.pins && check.pins.every(name => names.has(name))));
}
function validProperty(name, value) {
  if (name === "signed") return typeof value === "boolean";
  if (name === "clockEdge") return ["rising", "falling"].includes(value);
  if (["enablePolarity", "resetPolarity", "setPolarity"].includes(name)) return ["active-high", "active-low"].includes(value);
  if (name === "resetKind") return ["sync", "async"].includes(value);
  if (name === "selectEncoding") return ["binary", "one-hot", "priority"].includes(value);
  if (["priorityOrder", "branchOrder"].includes(name)) return ["lsb-first", "msb-first"].includes(value);
  if (name === "adderTopology") return ["scalar", "bit-parallel", "ripple", "carry-save"].includes(value);
  if (name === "slice") return value && Number.isSafeInteger(value.offset) && value.offset >= 0 && ["lsb", "msb"].includes(value.origin);
  return name === "resetValue" && (typeof value === "string" || Number.isSafeInteger(value));
}
function interfaceWidth(port) { return port?.formalWidth ?? port?.actualWidth ?? null; }
function compareText(left, right) { return left < right ? -1 : left > right ? 1 : 0; }
