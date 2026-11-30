import { parseLibertyFunction } from "./liberty_function.js";

const gateKinds = new Set(["and", "nand", "or", "nor", "inv", "buf", "xor", "xnor", "mux"]);
const functionStatuses = new Set(["complex", "recognized", "constant", "interface-only", "unsupported"]);
const compoundInputs = Object.freeze({
  21: ["A", "B1", "B2"], 211: ["A", "B", "C1", "C2"], 22: ["A1", "A2", "B1", "B2"],
  221: ["A", "B1", "B2", "C1", "C2"], 222: ["A1", "A2", "B1", "B2", "C1", "C2"],
  33: ["A1", "A2", "A3", "B1", "B2", "B3"]
});
const syntaxErrors = new Set(["function length limit", "unsupported function token", "function token limit",
  "function node limit", "function depth limit", "missing ')' in function", "expected function operand",
  "trailing function tokens", "function variable limit"]);
const own = (value, key) => Object.hasOwn(value || {}, key) ? value[key] : undefined;

// Analysis-only dependencies: no symbol, direction, source IR or layout changes.
// Pin lists come from the caller's effective, verified direction resolution.
export function resolveCellConnectivity(node, { inputPins, outputPins }) {
  const inputs = [...new Set(inputPins)].sort(), outputs = [...new Set(outputPins)].sort();
  const result = { combinational: false, source: node.inferenceSource || "unknown", dependencies: new Map(),
    unknownOutputs: new Map(), boundary: node.gateKind || "blackbox" };
  if (node.referencedModuleName) return { ...result, source: "module-definition", boundary: "module" };
  const explicit = node.hasExplicitGateKind || node.inferenceSource === "user-config" || node.inferenceSource === "override";
  if (explicit) {
    result.source = node.hasExplicitGateKind ? "override" : node.inferenceSource;
    if (gateKinds.has(node.gateKind)) return connectGate(result, node, inputs, outputs);
    return result;
  }
  const info = node.libraryInfo;
  if (info) {
    result.source = "library";
    if (info.logicStatus === "sequential") return result;
    if (!functionStatuses.has(info.logicStatus)) return unknown(result, outputs, "unsupported-library-cell");
    const functions = info.functions || {};
    result.combinational = Object.keys(functions).length > 0;
    if (result.combinational) result.boundary = null;
    return fromFunctions(result, node.portDescriptors || [], inputs, outputs, functions);
  }
  if (node.builtinRejection) return unknown(result, outputs,
    node.builtinRejection === "builtin-definition-conflict" ? "ambiguous-cell-definition" : "unverified-cell-pins");
  if (node.builtinInfo) return fromBuiltin(result, node, inputs, outputs);
  if (gateKinds.has(node.gateKind)) return connectGate(result, node, inputs, outputs);
  if (node.gateKind === "dff") return result;
  const type = node.ref?.type || "";
  const family = /^(AND[234]|OR[234]|AOI(?:21|211|22|221|222)|OAI(?:21|211|22|221|33))_X[1-9]\d*$/.exec(type);
  if (!family) return unknown(result, outputs, "unknown-cell-function");
  const primitive = /^(?:AND|OR)([234])$/.exec(family[1]);
  const expected = primitive ? Array.from({ length: Number(primitive[1]) }, (_, i) => "A" + (i + 1))
    : compoundInputs[family[1].slice(3)];
  const ports = (node.portDescriptors || []).filter((port) => !["power", "internal"].includes(port.role));
  const names = new Set(ports.map((port) => port.pin));
  const canonical = new Map(ports.map((port) => [port.pin, port.rawPin || port.pin]));
  const inputNames = new Set(inputs.map((pin) => canonical.get(pin)));
  // Reject missing/extra/concatenated pins, unverified directions and multi-output interfaces.
  if (outputs.length !== 1 || !["Z", "ZN", "Y"].includes(canonical.get(outputs[0])) ||
      inputs.length !== expected.length || inputNames.size !== expected.length || expected.some((pin) => !inputNames.has(pin)) ||
      names.size !== inputs.length + 1 || ports.some((port) => port.rawPin && port.rawPin !== port.pin && "\\" + port.rawPin !== port.pin) ||
      [...names].some((pin) => !inputs.includes(pin) && pin !== outputs[0])) {
    return unknown(result, outputs, "unverified-cell-pins");
  }
  result.source = "rule";
  return connectAll(result, inputs, outputs);
}

function fromBuiltin(result, node, inputs, outputs) {
  const info = node.builtinInfo;
  result.source = "builtin";
  result.boundary = info.category;
  if (info.status === "sequential" || info.status === "physical-only") return result;
  if (info.status !== "combinational") return unknown(result, outputs, "unsupported-library-cell");
  const ports = new Map((node.portDescriptors || []).map((port) => [port.pin, port]));
  const names = new Map();
  for (const pin of inputs) {
    const port = ports.get(pin), name = port?.rawPin || pin;
    // A visible port alone does not prove an actual input connection. Keep
    // incomplete dependencies local to the outputs that require this input.
    names.set(name, names.has(name) || port?.connectionIssue ? null : pin);
  }
  result.combinational = true; result.boundary = null;
  for (const pin of outputs) {
    const dependencies = own(info.outputs, ports.get(pin)?.rawPin || pin);
    if (!Array.isArray(dependencies)) { result.unknownOutputs.set(pin, "unknown-output-function"); continue; }
    if (dependencies.some((name) => !names.get(name))) {
      result.unknownOutputs.set(pin, "unverified-cell-pins"); continue;
    }
    result.dependencies.set(pin, dependencies.map((name) => names.get(name)).sort());
  }
  if (result.unknownOutputs.size) result.reason = "unverified-cell-pins";
  return result;
}

function connectGate(result, node, inputs, outputs) {
  const inputSet = new Set(inputs);
  const verified = new Set([...inputs, ...outputs]);
  const unresolved = (node.portDescriptors || []).some((port) =>
    !["power", "internal"].includes(port.role) &&
      (!verified.has(port.pin) || (inputSet.has(port.pin) && port.connectionIssue)));
  // A structural gate without verified data inputs is not a proven constant.
  if (!inputs.length || unresolved) return unknown(result, outputs, "unverified-cell-pins");
  return connectAll(result, inputs, outputs);
}

function connectAll(result, inputs, outputs) {
  result.combinational = true; result.boundary = null;
  // One shared dependency array also lets adapters share an internal junction.
  for (const pin of outputs) result.dependencies.set(pin, inputs);
  return result;
}

function unknown(result, outputs, reason) {
  result.reason = reason;
  for (const pin of outputs) result.unknownOutputs.set(pin, reason);
  return result;
}

function fromFunctions(result, ports, inputs, outputs, functions) {
  const descriptors = new Map(ports.map((port) => [port.pin, port]));
  const connectedInputs = inputs.filter((pin) => !descriptors.get(pin)?.connectionIssue);
  const names = new Map(connectedInputs.map((pin) => [pin, pin]));
  for (const pin of connectedInputs) {
    const raw = descriptors.get(pin)?.rawPin;
    if (raw && raw !== pin) names.set(raw, names.has(raw) && names.get(raw) !== pin ? null : pin);
  }
  const knownNames = new Set([...names].filter(([, pin]) => pin !== null).map(([name]) => name));
  for (const pin of outputs) {
    const expression = own(functions, pin) ?? own(functions, descriptors.get(pin)?.rawPin);
    if (typeof expression !== "string") { result.unknownOutputs.set(pin, "unknown-output-function"); continue; }
    try {
      const parsed = parseLibertyFunction(expression, knownNames);
      result.dependencies.set(pin, [...new Set(parsed.names.map((name) => names.get(name)))].sort());
    } catch (error) {
      // The bounded parser's rejected syntax is a partial semantic result;
      // unexpected exceptions still reach the owning operation's error log.
      if (error?.constructor !== Error || !(syntaxErrors.has(error.message) || error.message.startsWith("function references non-input "))) throw error;
      result.unknownOutputs.set(pin, "unknown-output-function");
    }
  }
  if (result.unknownOutputs.size) result.reason = "unknown-output-function";
  return result;
}
