import { resolveUnroutedNets, setNetRoutingEnabled } from "../domains/netlist/net_routing.js";

// Narrow queries/commands for the inspector; all writes use existing override
// commands so module workspaces and View History retain the same ownership.
export function createNetRoutingBridge({ readContext, updateOverrides, rebuild }) {
  return Object.freeze({
    isEnabled(netName, side = null) {
      const { fullGraph, graphOverrides } = readContext(side);
      return !resolveUnroutedNets(fullGraph, graphOverrides?.unroutedNets).has(netName);
    },
    setEnabled(netName, enabled, side = null) {
      const { fullGraph, graphOverrides, sideOverrides } = readContext(side);
      if (!netName || !fullGraph) return;
      const next = setNetRoutingEnabled(graphOverrides, fullGraph, netName, enabled);
      return rebuild(side, {
        activityOptions: { operation: "view.route-net", title: "Updating net routing" },
        viewCandidate: {
          [side ? "compare" : "single"]: { graphOverrides: side ? { ...sideOverrides, [side]: next } : next },
          commit: () => updateOverrides(side, overrides => { overrides.graphOverrides = next; })
        }
      });
    }
  });
}
