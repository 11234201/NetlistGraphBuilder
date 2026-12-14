import { OPERATOR_GROUPS } from "./defaultCellRules.js";
import { parseLibertyFunction } from "./liberty_function.js";

const scalarGates = new Set(["and", "nand", "or", "nor", "xor", "xnor", "inv", "buf", "aoi", "oai", "ao", "oa"]);
const bitwise = new Set(["AND", "OR", "XOR", "XNOR", "NOT", "BUF", "POS"]);
const scalarOperators = new Set(Object.values(OPERATOR_GROUPS).flat());
const rtlil = new Set(["AND", "OR", "XOR", "MUX", "ADD", "REDUCE_XOR"]);
const sequential = new Set(["dff", "register", "latch", "clock-gate"]);

// Classify the resolved instance before applying any presentation overrides.
// A scalar model means one output really depends on every effective input.
// The lane models still require positional proof at the consuming boundary.
export function cellDependencyModel(kind, operatorInfo, { pinDirections, builtinCell, libraryCell, pins, getPinWidth }) {
  const { source, naming } = kind;
  if (source === "module-definition" || source === "unknown") return null;
  if (source === "builtin" && builtinCell?.status === "sequential" ||
      source === "library" && ["sequential", "latch"].includes(libraryCell?.logic.status)) return "sequential";
  if (kind.kind === "blackbox" || kind.kind === "pmux" || operatorInfo?.family === "PMUX") return null;
  if (source === "rule" && !operatorInfo && (!naming?.complete || naming.interface !== "compatible")) return null;
  if (operatorInfo && operatorInfo.interfaceStatus !== "verified") return null;
  if (sequential.has(kind.kind) || ["DFF", "LATCH"].includes(operatorInfo?.family)) return "sequential";
  if (operatorInfo?.match?.source === "known-yosys-type") {
    return operatorInfo.analysisSemantics === "combinational" && rtlil.has(operatorInfo.family) ? "rtlil" : null;
  }
  if (source === "builtin" && builtinCell?.status !== "combinational" ||
      source === "library" && libraryCell?.logic.status !== "recognized") return null;

  const inputs = new Set();
  let output, scalar = true;
  for (const pin of pins) {
    const rule = pinDirections[pin.pinDisplayName || pin.pin];
    if (["power", "internal"].includes(rule?.role)) continue;
    if (!rule || rule.source === "fallback-guarantee" || inputs.has(pin.pin) || pin.pin === output) return null;
    if (rule.direction === "input") inputs.add(pin.pin);
    else if (rule.direction === "output" && !output) output = pin.pin;
    else return null;
    const width = getPinWidth(pin);
    if (!Number.isSafeInteger(width) || width < 1) return null;
    scalar &&= width === 1;
  }
  if (!output || !inputs.size) return null;
  if (source === "builtin" || source === "library") {
    if (!scalar) return null;
    const names = source === "builtin" ? builtinCell.outputs[output] : libraryInputs(libraryCell, output, inputs);
    return names?.length === inputs.size && names.every(name => inputs.has(name)) ? "scalar" : null;
  }
  if (operatorInfo) {
    if (operatorInfo.family === "MUX") return scalar ? "scalar" : "mux";
    if (bitwise.has(operatorInfo.family)) return scalar ? "scalar" : "bitwise";
    return scalar && scalarOperators.has(operatorInfo.family) ? "scalar-operator" : null;
  }
  if (!scalar || !scalarGates.has(kind.kind)) return null;
  if (["inv", "buf"].includes(kind.kind)) return inputs.size === 1 ? "scalar" : null;
  return inputs.size >= 2 ? "scalar" : null;
}

function libraryInputs(libraryCell, output, inputs) {
  const expression = libraryCell.pins[output]?.function;
  if (!expression) return null;
  try { return parseLibertyFunction(expression, inputs).names; }
  catch { return null; } // A required Liberty input is absent or has changed direction.
}
