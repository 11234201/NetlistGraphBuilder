import { MEASURED_GRAPH_CONTRACT } from "../src/contracts/measured_graph.js";
import { measureNetlistGraph } from "../src/domains/netlist/measure_graph.js";
import { placeNetlistBusJoins } from "../src/domains/netlist/netlist_bus_adapter_placement.js";
import { getLayoutProvider } from "../src/layout/layoutProvider.js";
import { ELK_LAYOUT_PROVIDER_ID, ElkLayoutProvider } from "../src/layout/elkLayoutProvider.js";

export async function getProductLayoutProvider(providerId) {
  const provider = getLayoutProvider(providerId);
  if (provider.id !== ELK_LAYOUT_PROVIDER_ID) return provider;
  const { default: Elk } = await import("../vendor/elkjs-0.11.1/lib/elk.bundled.js");
  return new ElkLayoutProvider({ elkFactory: () => new Elk() });
}

// Product regressions must exercise the same measured provider entry as the
// workspace. Explicit research providers can also support the legacy raw graph.
export function layoutProductGraph(provider, graph, options = {}) {
  if (provider.measurementContract !== MEASURED_GRAPH_CONTRACT) return provider.layout(graph, options);
  const measured = measureNetlistGraph(graph, {
    cellPinPitch: options.layoutPolicy?.spacing?.cellPinPitch,
    cellSpacing: options.layoutPolicy?.spacing?.cellSpacing,
    focusedOrderGroups: provider.id === "native-layered"
  });
  const result = provider.layoutMeasured(measured, options);
  const placeJoins = (positioned) => placeNetlistBusJoins(positioned, {
    initial: true, layoutPolicy: options.layoutPolicy, signal: options.signal
  });
  return typeof result?.then === "function" ? result.then(placeJoins) : placeJoins(result);
}
