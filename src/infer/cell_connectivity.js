// Current-level structural connectivity. The caller supplies effective pin
// directions from the shared graph; cell names, symbols and Boolean functions
// do not impose additional traversal boundaries.
export function resolveCellConnectivity(node, { inputPins, outputPins }) {
  const inputs = [...new Set(inputPins)].sort(), outputs = [...new Set(outputPins)].sort();
  const verified = new Set([...inputs, ...outputs]);
  const unresolvedPins = [...new Set((node.portDescriptors || []).filter((port) =>
    !["power", "internal"].includes(port.role) && !verified.has(port.pin)).map((port) => port.pin))].sort();
  const result = {
    traversable: inputs.length > 0 && outputs.length > 0,
    source: node.referencedModuleName ? "module-definition" : node.hasExplicitGateKind ? "override" : node.inferenceSource || "unknown",
    dependencies: new Map(), unknownOutputs: new Map(), unresolvedPins,
    boundary: !inputs.length ? "source" : !outputs.length ? "sink" : null
  };
  // Share one array so graph adapters can create a single junction, with
  // O(inputs + outputs) arcs even for wide multi-output cells or modules.
  for (const pin of outputs) {
    result.dependencies.set(pin, inputs);
    if (unresolvedPins.length) result.unknownOutputs.set(pin, "ambiguous-pin-direction");
  }
  if (unresolvedPins.length) result.reason = "ambiguous-pin-direction";
  return result;
}
