// Exact RTLIL internal types from Yosys techlibs/common/simlib.v (0.53).
// No prefix/token matching: unlisted $ cells retain the ordinary fallback.
const source = "yosys-rtlil-simlib";
const port = (name, role, direction = "input") => ({ name, role, direction });
const binary = ["add", "and", "or", "xor"];
const definitions = new Map(binary.map(name => [`$${name}`, {
  family: name.toUpperCase(), ports: [port("A", "data"), port("B", "data"), port("Y", "result", "output")],
  widths: { A: "A_WIDTH", B: "B_WIDTH", Y: "Y_WIDTH" }, signed: ["A_SIGNED", "B_SIGNED"], combinational: true
}]));
definitions.set("$reduce_xor", { family: "REDUCE_XOR", ports: [port("A", "data"), port("Y", "result", "output")],
  widths: { A: "A_WIDTH", Y: "Y_WIDTH" }, signed: ["A_SIGNED"], combinational: true });
definitions.set("$mux", { family: "MUX", ports: [port("A", "data"), port("B", "data"), port("S", "select"), port("Y", "result", "output")],
  widths: { A: "WIDTH", B: "WIDTH", Y: "WIDTH" }, combinational: true });
definitions.set("$adff", { family: "DFF", ports: [port("CLK", "clock"), port("ARST", "reset"), port("D", "data"), port("Q", "result", "output")],
  widths: { D: "WIDTH", Q: "WIDTH" }, combinational: false });

export function getYosysOperatorType(type) {
  const definition = definitions.get(type);
  if (!definition) return null;
  return { family: definition.family, source: "known-yosys-type", profile: {
    id: `yosys.${type}.v1`, family: definition.family, source, provenance: "premapped", ports: definition.ports,
    checks: type === "$mux" ? [{ kind: "constant", pin: "S", width: 1 }] : type === "$adff"
      ? ["CLK", "ARST"].map(pin => ({ kind: "constant", pin, width: 1 })) : []
  } };
}

// Numeric parameter facts are evaluated by the netlist owner. Missing,
// duplicated, symbolic and out-of-budget values cannot certify an interface.
export function validateYosysOperator(type, parameters = {}) {
  const definition = definitions.get(type), issues = [], checks = [], properties = {};
  if (!definition) return null;
  const values = parameters && typeof parameters === "object" && !Array.isArray(parameters) ? parameters : {};
  const value = (name, predicate) => {
    const result = Object.hasOwn(values, name) ? values[name] : null;
    if (!Number.isSafeInteger(result)) { issues.push({ reason: `yosys-parameter-unresolved:${name}` }); return null; }
    if (!predicate(result)) { issues.push({ reason: `yosys-parameter-invalid:${name}`, mismatch: true }); return null; }
    return result;
  };
  for (const [pin, name] of Object.entries(definition.widths)) {
    const width = value(name, width => width > 0);
    if (width !== null) checks.push({ kind: "constant", pin, width });
  }
  const evidence = value => ({ value, source });
  if (definition.signed) {
    const flags = definition.signed.map(name => value(name, flag => flag === 0 || flag === 1));
    if (flags.every(flag => flag !== null)) properties.signed = evidence(flags.every(flag => flag === 1));
  }
  if (type === "$adff") {
    const clock = value("CLK_POLARITY", flag => flag === 0 || flag === 1);
    const reset = value("ARST_POLARITY", flag => flag === 0 || flag === 1);
    const resetValue = value("ARST_VALUE", () => true);
    if (clock !== null) properties.clockEdge = evidence(clock ? "rising" : "falling");
    if (reset !== null) properties.resetPolarity = evidence(reset ? "active-high" : "active-low");
    if (resetValue !== null) properties.resetValue = evidence(resetValue);
    properties.resetKind = evidence("async");
  }
  return { issues, checks, properties, combinational: definition.combinational };
}
