import assert from "node:assert/strict";
import test from "node:test";
import { resolveOperatorProfile, SUPPORTED_OPERATOR_FAMILIES, OPERATOR_PROFILE_LIMITS } from "../../src/infer/operator_profiles.js";

const evidence = value => ({ value, source: "upstream-declaration" });
const makePins = (widths, outputs = ["Y"]) => Object.entries(widths).map(([name, actualWidth]) => ({ name,
  direction: outputs.includes(name) ? "output" : "input", directionSource: "resolved-interface", actualWidth }));
const resolve = (family, widths, extra = {}, options) => resolveOperatorProfile({ cellType: "OP_" + family,
  instance: "u", span: { line: 12, column: 3 }, pins: makePins(widths), ...extra }, options);
const port = (result, name) => result.ports.find(port => port.name === name);
const has = (result, code, reason) => result.diagnostics.some(item => item.code === code && (!reason || item.reason === reason));

test("arithmetic and bitwise families retain legal mixed actual widths without full-precision guesses", () => {
  for (const family of ["ADD", "SUB", "MUL", "DIV", "MOD", "POW", "AND", "OR", "XOR", "XNOR"]) {
    const result = resolve(family, { A: 8, B: 4, Y: 5 });
    assert.equal(result.family, family);
    assert.equal(result.interfaceStatus, "verified", family);
    assert.equal(result.widthStatus, "known");
    assert.equal(port(result, "A").role, "data");
    assert.equal(port(result, "Y").role, "result");
    assert.equal(port(result, "Y").actualWidth, 5);
    assert.equal(port(result, "Y").formalWidth, null);
    assert.equal(result.signed, null);
    assert.deepEqual(result.diagnostics, []);
  }
});

test("comparison, logical and reduction results use their own one-bit contracts", () => {
  for (const family of ["LT", "LE", "GT", "GE", "EQ", "NE", "EQX", "NEX", "LOGIC_AND", "LOGIC_OR"]) {
    const result = resolve(family, { A: 16, B: 3, Y: 1 });
    assert.equal(result.family, family);
    assert.equal(result.interfaceStatus, "verified");
    assert.equal(resolve(family, { A: 16, B: 3, Y: 8 }).interfaceStatus, "mismatch");
  }
  for (const family of ["LOGIC_NOT", "REDUCE_AND", "REDUCE_OR", "REDUCE_XOR", "REDUCE_XNOR", "REDUCE_NAND", "REDUCE_NOR", "REDUCE_BOOL"]) {
    const result = resolve(family, { A: 32, Y: 1 });
    assert.equal(result.family, family);
    assert.equal(result.interfaceStatus, "verified");
    assert.equal(result.ports.length, 2);
    assert.equal(resolve(family, { A: 32, Y: 4 }).interfaceStatus, "mismatch");
  }
  assert.equal(resolve("EQX", { A: 1, B: 1, Y: 1 }).symbol, "===");
  assert.equal(resolve("NEX", { A: 1, B: 1, Y: 1 }).symbol, "!==");
  assert.equal(resolve("REDUCE_MEDIAN", { A: 8, Y: 1 }).applicable, false);
});

test("unary and shift operators keep data and shift/count roles distinct", () => {
  for (const family of ["NEG", "POS", "NOT", "BUF"]) {
    const result = resolve(family, { A: 8, Y: 8 });
    assert.equal(result.interfaceStatus, "verified");
    assert.equal(result.ports.length, 2);
    assert.equal(resolve(family, { A: 8, B: 8, Y: 8 }).interfaceStatus, "mismatch");
  }
  for (const family of ["SHL", "SHR", "SSHL", "SSHR"]) {
    const result = resolve(family, { A: 16, B: 3, Y: 16 });
    assert.equal(result.interfaceStatus, "verified");
    assert.equal(port(result, "B").role, "shift");
    assert.equal(result.family, family);
  }
});

test("vector MUX arity is the number of named data ports, independently of connection width", () => {
  const result = resolve("MUX", { A: 2, B: 2, S: 1, Y: 2 });
  assert.equal(result.interfaceStatus, "verified");
  assert.equal(result.symbol, "?:");
  assert.equal(result.ports.filter(item => item.role === "data").length, 2);
  assert.equal(port(result, "S").role, "select");
  const four = resolve("MUX", { A: 8, B: 8, C: 8, D: 8, S: 2, Y: 8 });
  assert.equal(four.interfaceStatus, "verified");
  assert.equal(four.ports.filter(item => item.role === "data").length, 4);
  const wrongSelect = resolve("MUX", { A: 8, B: 8, C: 8, D: 8, S: 1, Y: 8 });
  assert.equal(wrongSelect.interfaceStatus, "mismatch");
  assert.equal(wrongSelect.widthStatus, "conflict");
  assert.ok(has(wrongSelect, "vector-interface-mismatch", "width-constraint-conflict"));
  const wrongData = resolve("MUX", { A: 8, B: 4, S: 1, Y: 8 });
  assert.equal(wrongData.cellClass, "operator");
  assert.ok(has(wrongData, "vector-interface-mismatch", "equal-width-required"));
  assert.equal(wrongData.ports.length, 4);
});

test("MUX selector validation waits for a verified port interface rather than counting arbitrary inputs", () => {
  const pins = makePins({ A: 8, B: 8, C: 8, D: 8, S: 1, Y: 8 });
  pins[0].direction = "unknown";
  const result = resolve("MUX", {}, { pins });
  assert.equal(result.interfaceStatus, "unknown");
  assert.equal(port(result, "A").direction, "unknown");
  assert.ok(has(result, "operator-interface-unverified", "pin-direction-unknown"));
  assert.equal(has(result, "vector-interface-mismatch", "width-constraint-conflict"), false);
  assert.equal(resolve("MUX", { A: 8, B: 8, CLK: 1, S: 2, Y: 8 }).interfaceStatus, "unknown");
  const indexed = resolve("MUX32", Object.fromEntries([...Array.from({ length: 12 }, (_, i) => ["D" + i, 8]), ["S", 4], ["Y", 8]]));
  assert.equal(indexed.interfaceStatus, "verified");
  assert.equal(indexed.ports.filter(item => item.role === "data").length, 12);
  assert.equal(port(indexed, "D10").order, 10);
});

test("a formal interface width is retained separately from legal input/output actual resizing", () => {
  const pins = makePins({ A: 4, B: 8, Y: 4 }).map(item => ({ ...item, formalWidth: 8 }));
  const result = resolve("ADD", {}, { pins });
  assert.equal(result.interfaceStatus, "verified");
  assert.deepEqual(result.ports.map(({ name, actualWidth, formalWidth }) => [name, actualWidth, formalWidth]), [["A", 4, 8], ["B", 8, 8], ["Y", 4, 8]]);
  const comparePins = makePins({ A: 8, B: 4, Y: 8 });
  comparePins.find(item => item.name === "Y").formalWidth = 1;
  assert.equal(resolve("LT", {}, { pins: comparePins }).interfaceStatus, "verified");
});

test("signedness comes from explicit operator evidence, never from a connected signal declaration", () => {
  const pins = makePins({ A: 8, B: 8, Y: 8 }).map(item => ({ ...item, actualSigned: true }));
  assert.equal(resolve("ADD", {}, { pins }).signed, null);
  const signed = resolve("ADD", {}, { pins, properties: { signed: evidence(true) } });
  assert.equal(signed.signed, true);
  assert.equal(signed.properties.signed.source, "upstream-declaration");
  const unsupported = resolve("ADD", {}, { pins, properties: { signed: true } });
  assert.equal(unsupported.interfaceStatus, "unknown");
  assert.equal(unsupported.signed, null);
});

test("uncertain PMUX, vector adders and carry/ternary families remain known but unverified", () => {
  for (const family of ["PMUX", "ADDC", "TADD"]) {
    const result = resolve(family, { A: 8, B: 8, Y: 8 });
    assert.equal(result.family, family);
    assert.equal(result.recognized, true);
    assert.equal(result.cellClass, "operator");
    assert.equal(result.interfaceStatus, "unknown");
    assert.equal(result.symbol, family);
    assert.equal(result.ports.length, 3);
    assert.ok(has(result, "operator-interface-unverified", "profile-evidence-required"));
  }
  for (const family of ["FA", "HA"]) {
    const widths = family === "FA" ? { A: 1, B: 1, CI: 1, S: 1, CO: 1 } : { A: 1, B: 1, S: 1, CO: 1 };
    const scalar = resolve(family, {}, { pins: makePins(widths, ["S", "CO"]) });
    assert.equal(scalar.interfaceStatus, "verified");
    assert.equal(port(scalar, "S").role, "sum");
    assert.equal(port(scalar, "CO").role, "carry");
    const vector = resolve(family, {}, { pins: makePins(Object.fromEntries(Object.keys(widths).map(name => [name, 8])), ["S", "CO"]) });
    assert.equal(vector.interfaceStatus, "unknown");
  }
});

const pmuxProfile = {
  id: "declared.parallel-pmux", source: "upstream-interface", family: "PMUX",
  ports: [{ name: "A", role: "default-data", direction: "input" }, { name: "B", role: "packed-data", direction: "input" },
    { name: "S", role: "select", direction: "input" }, { name: "Y", role: "result", direction: "output" }],
  checks: [{ kind: "equal", pins: ["A", "Y"] }, { kind: "product", pin: "B", pins: ["A", "S"] }]
};
const pmuxProperties = { selectEncoding: evidence("one-hot"), branchOrder: evidence("lsb-first") };
test("an explicit PMUX profile validates its own packed interface and selector evidence", () => {
  const result = resolve("PMUX", { A: 8, B: 32, S: 4, Y: 8 }, { properties: pmuxProperties }, { profile: pmuxProfile });
  assert.equal(result.interfaceStatus, "verified");
  assert.equal(port(result, "B").role, "packed-data");
  assert.equal(result.properties.selectEncoding.value, "one-hot");
  assert.equal(result.symbol, "PMUX");
  assert.equal(resolve("PMUX", { A: 8, B: 31, S: 4, Y: 8 }, { properties: pmuxProperties }, { profile: pmuxProfile }).interfaceStatus, "mismatch");
  const unchecked = { ...pmuxProfile, checks: [] };
  assert.equal(resolve("PMUX", { A: 8, B: 31, S: 4, Y: 8 }, { properties: pmuxProperties }, { profile: unchecked }).interfaceStatus, "mismatch");
  assert.equal(resolve("PMUX", { A: 8, B: 32, S: 4, Y: 8 }, { properties: { ...pmuxProperties, selectEncoding: evidence("binary") } }).interfaceStatus, "mismatch");
  const noEncoding = resolve("PMUX", { A: 8, B: 32, S: 4, Y: 8 }, {}, { profile: pmuxProfile });
  assert.equal(noEncoding.interfaceStatus, "unknown");
  const priority = resolve("PMUX", { A: 8, B: 32, S: 4, Y: 8 }, { properties: { ...pmuxProperties, selectEncoding: evidence("priority") } }, { profile: pmuxProfile });
  assert.ok(has(priority, "operator-interface-unverified", "property-evidence-required:priorityOrder"));
});

test("explicit carry/ternary/parallel-adder interfaces carry roles without inventing a formula", () => {
  for (const family of ["FA", "HA", "ADDC", "TADD"]) {
    const profile = { id: "declared." + family, source: "upstream-interface", family,
      ports: [{ name: "left", role: "data", direction: "input" }, { name: "right", role: "data", direction: "input" },
        { name: "sum", role: "sum", direction: "output" }, { name: "carry", role: "carry", direction: "output" }],
      checks: [{ kind: "equal", pins: ["left", "right", "sum", "carry"] }] };
    const pins = makePins({ left: 8, right: 8, sum: 8, carry: 8 }, ["sum", "carry"]);
    const properties = { adderTopology: evidence("bit-parallel") };
    const result = resolve(family, {}, { pins, properties }, { profile });
    assert.equal(result.interfaceStatus, "verified");
    assert.equal(port(result, "carry").role, "carry");
    assert.equal(Object.hasOwn(result, "carryFormula"), false);
    pins.find(item => item.name === "carry").direction = "input";
    assert.equal(resolve(family, {}, { pins, properties }, { profile }).interfaceStatus, "mismatch");
  }
});

test("SLICE and TRIBUF require their missing positional/control evidence explicitly", () => {
  assert.equal(resolve("SLICE", { A: 16, Y: 4 }).interfaceStatus, "unknown");
  const slice = { properties: { slice: evidence({ offset: 4, origin: "lsb" }) } };
  assert.equal(resolve("SLICE", { A: 16, Y: 4 }, slice).interfaceStatus, "verified");
  assert.ok(has(resolve("SLICE", { A: 16, Y: 4 }, { properties: { slice: evidence({ offset: 13, origin: "lsb" }) } }), "vector-interface-mismatch", "slice-out-of-range"));
  assert.equal(resolve("TRIBUF", { A: 8, EN: 1, Y: 8 }).interfaceStatus, "unknown");
  const enabled = { properties: { enablePolarity: evidence("active-low") } };
  assert.equal(resolve("TRIBUF", { A: 8, EN: 1, Y: 8 }, enabled).interfaceStatus, "verified");
  assert.equal(resolve("TRIBUF", { A: 8, EN: 8, Y: 8 }, enabled).interfaceStatus, "mismatch");
});

test("vector sequential data roles are separate from clock/enable/reset evidence", () => {
  const pins = makePins({ clocked_on: 1, next_state: 16, clear: 1, Q: 16 }, ["Q"]);
  const unverified = resolve("ADFFR_PN_GATE", {}, { pins });
  assert.equal(unverified.family, "DFF");
  assert.equal(unverified.interfaceStatus, "unknown");
  assert.equal(port(unverified, "next_state").role, "data");
  assert.equal(port(unverified, "clocked_on").role, "clock");
  assert.equal(port(unverified, "clear").role, "reset");
  assert.equal(Object.hasOwn(unverified.properties, "resetPolarity"), false);
  const properties = { clockEdge: evidence("rising"), resetKind: evidence("async"), resetPolarity: evidence("active-low"), resetValue: evidence("0") };
  assert.equal(resolve("ADFFR_PN_GATE", {}, { pins, properties }).interfaceStatus, "verified");
  assert.equal(resolve("DFF", { D: 8, CLK: 1, Q: 4 }, { pins: makePins({ D: 8, CLK: 1, Q: 4 }, ["Q"]), properties: { clockEdge: evidence("rising") } }).interfaceStatus, "mismatch");
  const latch = resolve("LATCH", {}, { pins: makePins({ D: 8, EN: 1, Q: 8 }, ["Q"]), properties: { enablePolarity: evidence("active-high") } });
  assert.equal(latch.interfaceStatus, "verified");
  assert.equal(port(latch, "EN").role, "enable");
});

test("every supported operator keeps its ports, profile and failure reasons across wrappers", () => {
  const cases = [
    ["ADD SUB MUL DIV MOD POW AND OR XOR XNOR SHL SHR SSHL SSHR", { A: 8, B: 3, Y: 8 }],
    ["LT LE GT GE EQ NE EQX NEX LOGIC_AND LOGIC_OR", { A: 8, B: 3, Y: 1 }],
    ["NEG POS NOT BUF", { A: 8, Y: 8 }],
    ["LOGIC_NOT REDUCE_AND REDUCE_OR REDUCE_XOR REDUCE_XNOR REDUCE_NAND REDUCE_NOR REDUCE_BOOL", { A: 8, Y: 1 }],
    ["MUX SELECTOR", { A: 8, B: 8, S: 1, Y: 8 }, { selectEncoding: evidence("binary") }],
    ["PMUX", { A: 8, B: 16, S: 2, Y: 8 }, pmuxProperties],
    ["ADDC TADD", { A: 8, B: 8, C: 8, Y: 8 }],
    ["TRIBUF", { A: 8, EN: 1, Y: 8 }, { enablePolarity: evidence("active-high") }],
    ["SLICE", { A: 8, Y: 4 }, { slice: evidence({ offset: 2, origin: "lsb" }) }],
    ["FA", { A: 1, B: 1, CI: 1, S: 1, CO: 1 }, {}, ["S", "CO"]],
    ["HA", { A: 1, B: 1, S: 1, CO: 1 }, {}, ["S", "CO"]],
    ["DFF", { D: 8, CLK: 1, Q: 8 }, { clockEdge: evidence("rising") }, ["Q"]],
    ["LATCH", { D: 8, EN: 1, Q: 8 }, { enablePolarity: evidence("active-high") }, ["Q"]]
  ];
  assert.deepEqual(cases.flatMap(([names]) => names.split(" ")).sort(), [...SUPPORTED_OPERATOR_FAMILIES].sort());
  for (const [names, widths, properties, outputs] of cases) {
    for (const family of names.split(" ")) {
      const good = makePins(widths, outputs);
      const bad = good.map((pin, index) => index ? pin : { ...pin, direction: "output" });
      // These families have no universal port convention. Supply only the
      // interface so the matcher must still find the family in the name.
      const profile = ["ADDC", "TADD", "SELECTOR"].includes(family) ? {
        id: "fixture." + family, source: "fixture", family,
        ports: good.map(({ name, direction }) => ({ name, direction,
          role: name === "Y" ? "result" : name === "S" ? "select" : "data" }))
      } : undefined;
      for (const [pins, expected] of [[good, "verified"], [bad, "mismatch"]]) {
        let baseline;
        for (const prefix of ["", "OP_", "xxx_", "RTL_", "LIB_", "CORE_", "WORD_", "VENDOR_", "P" + family.length * 8017 + "_"]) {
          const type = prefix + family + "_X1";
          const result = resolveOperatorProfile({ cellType: type, pins, properties }, { profile });
          assert.equal(result.family, family, type);
          assert.equal(result.interfaceStatus, expected, type);
          assert.equal(type.slice(result.match.start, result.match.end), family, type);
          const facts = [result.match.source, result.provenance, result.semanticProfileId, result.ports,
            result.diagnostics.map(({ code, reason, pin }) => [code, reason, pin])];
          baseline ??= facts;
          assert.deepEqual(facts, baseline, type);
        }
      }
    }
  }
});

test("literal namespace matching and exact aliases do not claim existing library or module semantics", () => {
  assert.equal(resolveOperatorProfile({ cellType: "LIB_ADD_X1", pins: [] }, { namespaces: [] }).applicable, false);
  const unit = resolveOperatorProfile({ cellType: "UNIT_LOGIC_AND_CELL", pins: makePins({ A: 8, B: 3, Y: 1 }) }, { namespaces: ["UNIT_"] });
  assert.equal(unit.family, "LOGIC_AND");
  assert.equal(unit.originalType.slice(unit.match.start, unit.match.end), "LOGIC_AND");
  assert.equal(resolveOperatorProfile({ cellType: "RXabc_ADD", pins: [] }, { namespaces: ["RX.*_"] }).applicable, false);
  assert.ok(has(resolveOperatorProfile({ cellType: "LIB_" + "x".repeat(OPERATOR_PROFILE_LIMITS.typeLength), pins: [] }), "operator-profile-budget"));
  for (const namespaces of [["FOO_", "FOO_AND_"], ["FOO_AND_", "FOO_"]]) {
    const scoped = resolveOperatorProfile({ cellType: "FOO_AND_SUB", pins: makePins({ A: 8, B: 8, Y: 8 }) }, { namespaces });
    assert.equal(scoped.match.namespace, "FOO_AND_");
    assert.equal(scoped.family, "SUB");
  }
  const alias = resolveOperatorProfile({ cellType: "custom-adder", pins: makePins({ A: 8, B: 4, Y: 9 }) }, { aliases: [{ type: "custom-adder", family: "ADD" }], namespaces: [] });
  assert.equal(alias.interfaceStatus, "verified");
  assert.equal(alias.match.source, "type-alias");
  for (const semanticSource of ["module-definition", "user-config", "library", "builtin"]) {
    assert.equal(resolve("ADD", {}, { semanticSource }).applicable, false);
  }
  assert.equal(resolve("ADD_MUX", { A: 8, B: 8, Y: 8 }).family, null);
  assert.ok(has(resolve("BRAND", { A: 8, B: 8, Y: 8 }, {}, { namespaces: ["OP_"] }), "operator-family-unknown"));
});

test("unknown and malformed interfaces retain source names, original directions and structured reasons", () => {
  assert.equal(resolve("XYZ", {}, {}).applicable, false);
  const result = resolve("XYZ", { A: 8, B: 8, Y: 8 }, {}, { namespaces: ["OP_"] });
  assert.equal(result.cellClass, "blackbox");
  assert.equal(result.ports.length, 3);
  assert.ok(has(result, "operator-family-unknown"));
  assert.equal(result.diagnostics[0].instance, "u");
  assert.equal(result.diagnostics[0].cellType, "OP_XYZ");
  assert.deepEqual(result.diagnostics[0].span, { line: 12, column: 3 });
  const pins = makePins({ A: 8, B: 8, Y: 8 });
  pins.push({ ...pins[0] });
  const duplicate = resolve("ADD", {}, { pins });
  assert.equal(duplicate.ports.length, 4);
  assert.ok(has(duplicate, "vector-interface-mismatch", "duplicate-pin"));
  pins[0] = { ...pins[0], role: "reset", roleSource: "override" };
  const overridden = resolve("ADD", {}, { pins });
  assert.equal(port(overridden, "A").role, "reset");
  assert.equal(port(overridden, "A").expectedRole, "data");
  assert.ok(has(overridden, "vector-interface-mismatch", "pin-role-conflict"));
  assert.equal(resolve("ADD", { A: 8, Y: 8 }).interfaceStatus, "mismatch");
});

test("the configured operator limits include the last allowed type, alias and pin", () => {
  const limits = OPERATOR_PROFILE_LIMITS;
  const pins = makePins({ A: 8, B: 8, Y: 8 });
  const type = "x".repeat(limits.typeLength - 4) + "_ADD";
  assert.equal(resolveOperatorProfile({ cellType: type, pins }).interfaceStatus, "verified");
  assert.ok(has(resolveOperatorProfile({ cellType: "x" + type, pins }), "operator-profile-budget"));
  const aliases = Array.from({ length: limits.aliases }, (_, index) => ({ type: "T" + index, family: "ADD" }));
  const input = { cellType: aliases.at(-1).type, pins };
  assert.equal(resolveOperatorProfile(input, { aliases }).interfaceStatus, "verified");
  aliases.push({ type: "extra", family: "ADD" });
  assert.ok(has(resolveOperatorProfile(input, { aliases }), "operator-profile-invalid"));
  const atLimit = Array.from({ length: limits.pins }, (_, index) => ({ name: "P" + index, direction: "input" }));
  const result = resolve("ADD", {}, { pins: atLimit });
  assert.equal(result.ports.length, limits.pins);
  assert.equal(result.diagnostics.length, limits.diagnostics);
  assert.equal(result.interfaceStatus, "mismatch");
});

test("width and profile boundaries return bounded diagnostics without coercion or source mutation", () => {
  for (const width of [0, -1, "8", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const result = resolve("ADD", { A: width, B: 8, Y: 8 });
    assert.equal(result.interfaceStatus, "mismatch");
    assert.ok(has(result, "vector-interface-mismatch", "invalid-actual-width"));
  }
  const unknown = resolve("ADD", { A: null, B: 8, Y: 8 });
  assert.equal(unknown.interfaceStatus, "unknown");
  assert.equal(unknown.widthStatus, "unknown");
  assert.equal(resolve("ADD", { A: 65536, B: 65536, Y: 65536 }).ports.length, 3);
  const overflow = resolve("PMUX", { A: Number.MAX_SAFE_INTEGER, B: 1, S: 2, Y: Number.MAX_SAFE_INTEGER }, { properties: pmuxProperties }, { profile: pmuxProfile });
  assert.ok(has(overflow, "vector-interface-mismatch", "width-constraint-overflow"));
  const budget = resolve("ADD", {}, { pins: Array.from({ length: OPERATOR_PROFILE_LIMITS.pins + 1 }, (_, index) => ({ name: "P" + index })) });
  assert.ok(has(budget, "operator-profile-budget"));
  const badProfile = { id: "unsafe", source: "config", ports: [{ name: "A", role: "data", direction: "input" }], checks: [{ kind: "callback", execute() { assert.fail("profiles must never execute callbacks"); } }] };
  assert.equal(resolve("ADD", { A: 8, B: 8, Y: 8 }, {}, { profile: badProfile }).interfaceStatus, "unknown");
  const input = { cellType: "OP_MUX", instance: "\\u/escaped", pins: makePins({ A: 2, B: 2, S: 1, Y: 2 }) };
  const before = structuredClone(input);
  for (const item of input.pins) Object.freeze(item);
  Object.freeze(input.pins); Object.freeze(input);
  const normal = resolveOperatorProfile(input);
  assert.deepEqual(input, before);
  assert.deepEqual(resolveOperatorProfile({ ...input, pins: input.pins.toReversed() }), normal);
  assert.equal(Object.isFrozen(SUPPORTED_OPERATOR_FAMILIES), true);
});

test("configuration failures and malicious property extras do not escape the profile boundary", () => {
  const invalid = resolve("ADD", { A: 8, B: 8, Y: 8 }, {}, { namespaces: [""] });
  assert.equal(invalid.applicable, false);
  assert.ok(has(invalid, "operator-profile-invalid", "invalid-matching-configuration"));
  const huge = resolveOperatorProfile({ cellType: "OP_" + "x".repeat(OPERATOR_PROFILE_LIMITS.typeLength), pins: [] });
  assert.ok(has(huge, "operator-profile-budget", "cell-type-length"));
  const slice = resolve("SLICE", { A: 16, Y: 4 }, { properties: { slice: evidence({ offset: 4, origin: "lsb", ignored() { assert.fail("must not execute"); } }) } });
  assert.deepEqual(slice.properties.slice.value, { offset: 4, origin: "lsb" });
  assert.doesNotThrow(() => structuredClone(slice));
  const unknown = resolve("UNKNOWN", { A: -1 }, {}, { namespaces: ["OP_"] });
  assert.equal(unknown.widthStatus, "conflict");
});
