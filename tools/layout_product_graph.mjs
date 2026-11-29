import { MEASURED_GRAPH_CONTRACT } from "../src/contracts/measured_graph.js";
import { measureNetlistGraph } from "../src/domains/netlist/measure_graph.js";

// Product regressions must exercise the same measured provider entry as the
// workspace. Simple and explicit legacy providers retain their original path.
export function layoutProductGraph(provider, graph, options = {}) {
  if (provider.measurementContract !== MEASURED_GRAPH_CONTRACT) return provider.layout(graph, options);
  const measured = measureNetlistGraph(graph, {
    cellPinPitch: options.layoutPolicy?.spacing?.cellPinPitch,
    cellSpacing: options.layoutPolicy?.spacing?.cellSpacing,
    focusedOrderGroups: provider.id === "native-layered"
  });
  return provider.layoutMeasured(measured, options);
}
