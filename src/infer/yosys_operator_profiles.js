// Exact RTLIL internal types from Yosys techlibs/common/simlib.v (0.53).
// Unlisted RTLIL names do not inherit generic operator conventions.
const source = "yosys-rtlil-simlib";
const port = (name, role, direction = "input") => ({ name, role, direction });
const binary = ["add", "sub", "mul", "div", "mod", "and", "or", "xor", "xnor", "logic_and", "logic_or",
  "lt", "le", "eq", "ne", "eqx", "nex", "ge", "gt"];
const definitions = new Map(binary.map(name => [`$${name}`, {
  family: name.toUpperCase(), ports: [port("A", "data"), port("B", "data"), port("Y", "result", "output")],
  widths: { A: "A_WIDTH", B: "B_WIDTH", Y: "Y_WIDTH" }, signed: ["A_SIGNED", "B_SIGNED"], combinational: true
}]));
const unary = ["not", "logic_not", "neg", "pos", "reduce_and", "reduce_or", "reduce_xor", "reduce_xnor", "reduce_bool"];
for (const name of unary) {
  definitions.set("$" + name, { family: name.toUpperCase(), ports: [port("A", "data"), port("Y", "result", "output")],
    widths: { A: "A_WIDTH", Y: "Y_WIDTH" }, signed: ["A_SIGNED"], combinational: true });
}
definitions.set("$buf", { family: "BUF", ports: [port("A", "data"), port("Y", "result", "output")],
  widths: { A: "WIDTH", Y: "WIDTH" }, combinational: true });
definitions.set("$mux", { family: "MUX", ports: [port("A", "data"), port("B", "data"), port("S", "select"), port("Y", "result", "output")],
  widths: { A: "WIDTH", B: "WIDTH", Y: "WIDTH" }, combinational: true });
// A packed parallel selector cannot use the ordinary two-input MUX lane
// dependencies. Verify the interface while keeping reconvergence conservative.
definitions.set("$pmux", { family: "PMUX", ports: [port("A", "default-data"), port("B", "packed-data"),
  port("S", "select"), port("Y", "result", "output")], widths: { A: "WIDTH", S: "S_WIDTH", Y: "WIDTH" } });
definitions.set("$dff", { family: "DFF", ports: [port("CLK", "clock"), port("D", "data"), port("Q", "result", "output")],
  widths: { D: "WIDTH", Q: "WIDTH" }, combinational: false });
for (const type of ["$adff", "$adffe"]) {
  const controls = [port("CLK", "clock"), port("ARST", "reset")];
  if (type === "$adffe") controls.push(port("EN", "enable"));
  definitions.set(type, { family: "DFF", ports: [...controls, port("D", "data"), port("Q", "result", "output")],
    widths: { D: "WIDTH", Q: "WIDTH" }, combinational: false });
}

export function getYosysOperatorType(type) {
  const definition = definitions.get(type);
  if (!definition) return null;
  return { family: definition.family, source: "known-yosys-type", profile: {
    id: `yosys.${type}.v1`, family: definition.family, source, provenance: "premapped", ports: definition.ports,
    checks: definition.ports.filter(({ name, role }) => !Object.hasOwn(definition.widths, name) && ["clock", "reset", "enable", "select"].includes(role))
      .map(({ name }) => ({ kind: "constant", pin: name, width: 1 }))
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
  if (type === "$pmux") {
    // The common packed interface checks B after parameter validation.
    properties.selectEncoding = evidence("one-hot");
    properties.branchOrder = evidence("lsb-first");
  }
  if (definition.signed) {
    const flags = definition.signed.map(name => value(name, flag => flag === 0 || flag === 1));
    if (flags.every(flag => flag !== null)) properties.signed = evidence(flags.every(flag => flag === 1));
  }
  if (definition.family === "DFF") {
    const clock = value("CLK_POLARITY", flag => flag === 0 || flag === 1);
    if (clock !== null) properties.clockEdge = evidence(clock ? "rising" : "falling");
  }
  if (type === "$adffe") {
    const enable = value("EN_POLARITY", flag => flag === 0 || flag === 1);
    if (enable !== null) properties.enablePolarity = evidence(enable ? "active-high" : "active-low");
  }
  if (type === "$adff" || type === "$adffe") {
    const reset = value("ARST_POLARITY", flag => flag === 0 || flag === 1);
    const resetValue = value("ARST_VALUE", () => true);
    if (reset !== null) properties.resetPolarity = evidence(reset ? "active-high" : "active-low");
    if (resetValue !== null) properties.resetValue = evidence(resetValue);
    properties.resetKind = evidence("async");
  }
  return { issues, checks, properties, combinational: definition.combinational };
}
