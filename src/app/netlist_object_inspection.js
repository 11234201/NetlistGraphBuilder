import { inspectGraphNet, inspectGraphPortGroup } from "../analysis/graphInspector.js";
import { findGraphNodeById, findGraphNodeByName, findGraphSyntheticBusTrunk, resolveGraphSignalRange } from "../domains/netlist/graph_object_refs.js";
import { inspectNetlistBusAdapter } from "../domains/netlist/netlist_bus_adapter_inspection.js";
import { bindObjectDetailsPanel, renderObjectDetails } from "../ui/objectDetailsPanel.js";
import { bindNetRoutingPanel, renderNetRoutingPanel } from "../ui/net_routing_panel.js";
import { renderNetTimingPanel } from "../ui/timingPanel.js";
import { writeProcessLogSafely } from "./processLog.js";

export function findPositionedInspectionNode(displayGraph, node) {
  const displayed = findGraphNodeById(displayGraph, node?.id);
  return Number.isFinite(displayed?.width) && Number.isFinite(displayed?.height) ? displayed : null;
}

export function createNetlistNetInspection({ readGraph, readDisplayGraph, readDetails, readOptions, readHierarchyContext,
  onSelection, netRouting, logBusTrunkInspectionFailure, logConnectionSummaryFailure }) {
  const reportedBusTrunkFailures = { single: new WeakSet(), left: new WeakSet(), right: new WeakSet() };
  const reportedSummaryFailures = { single: new WeakSet(), left: new WeakSet(), right: new WeakSet() };
  return function renderNetSelection(netName, side = null) {
    onSelection(side);
    const graph = readGraph(side);
    const displayed = readDisplayGraph(side);
    const trunk = findGraphSyntheticBusTrunk(displayed, netName);
    const logicalNet = !trunk && graph?.edges.some(edge => edge.net === netName);
    const signalRange = graph && !trunk && !logicalNet ? resolveGraphSignalRange(graph, netName) : null;
    const inspection = trunk ? inspectNetlistAdapterTrunk(displayed, trunk, (error) => {
      const failures = reportedBusTrunkFailures[side || "single"];
      if (failures.has(trunk)) return;
      failures.add(trunk);
      logBusTrunkInspectionFailure?.({
        operation: "netlist.inspector.bus-trunk", code: "netlist.bus-trunk-mapping-unavailable", error,
        side, moduleName: displayed.moduleName, netName, adapterId: trunk.busAdapterNodeId,
        outcome: "connection endpoints retained"
      });
    }) : inspectGraphNet(graph, netName, {
      signalRange, hierarchyContext: side ? null : readHierarchyContext(), summarizeConnections: true,
      onSummaryFailure(error) {
        const failures = reportedSummaryFailures[side || "single"];
        if (failures.has(graph)) return;
        failures.add(graph);
        writeProcessLogSafely(logConnectionSummaryFailure, {
          operation: "netlist.inspector.connection-summary", code: "netlist.connection-summary-unavailable",
          side, moduleName: graph.moduleName, netName, error, outcome: "exact connection rows retained"
        });
      }
    });
    const canRoute = !trunk && !signalRange && (logicalNet || graph?.unroutedNets?.includes(netName));
    renderNetInspection({ details: readDetails(), inspection, netName, side,
      netTiming: trunk ? null : graph?.netTiming?.[netName], netRouting: canRoute ? netRouting : null,
      readOptions, onRoutingChange: () => renderNetSelection(netName, side) });
  };
}

function inspectNetlistAdapterTrunk(graph, trunk, onFailure) {
  const inspection = inspectGraphNet(graph, trunk.net);
  try {
    const adapter = graph.nodes.find(node => node.id === trunk.busAdapterNodeId);
    const adapterInspection = inspectNetlistBusAdapter(graph, adapter);
    if (!adapterInspection) throw new Error("Bus adapter for the selected connection is unavailable");
    return { ...inspection, busMapping: adapterInspection.busMapping };
  } catch (error) {
    writeProcessLogSafely(onFailure, error);
    return inspection;
  }
}

function renderNetInspection({ details, inspection, netName, netTiming, side, netRouting,
  readOptions, onRoutingChange }) {
  const canRoute = netRouting && netName;
  const label = inspection.summary.find(([key]) => key === "Name")?.[1] || netName;
  const identity = { kind: "net", id: netName, label, ref: { name: netName } };
  details.className = "details-block";
  details.innerHTML = `${renderObjectDetails(inspection, {
    ...readOptions(identity, side),
    connectionTools: canRoute ? renderNetRoutingPanel(netRouting.isEnabled(netName, side)) : ""
  })}${renderNetTimingPanel(netTiming)}`;
  bindObjectDetailsPanel(details, inspection);
  if (canRoute) bindNetRoutingPanel(details, (enabled) => {
    netRouting.setEnabled(netName, enabled, side);
    onRoutingChange();
  });
}

export function createNetlistPortInspection({ readSelection, readGraph, readHierarchyContext, readOptions,
  readDetails, inspectAnalysis, updateCellDefinitionControls }) {
  return {
    resolveSource(side, node) {
      const selected = readSelection?.(side);
      return selected && selected.kind !== "net"
        ? findGraphNodeByName(readGraph(side), selected.kind, selected.localId, selected.occurrencePath) || node : node;
    },
    renderGroup(side, node) {
      const selected = readSelection?.(side);
      if (!selected || !["port", "input", "output"].includes(selected.kind)) return false;
      const inspection = inspectGraphPortGroup(readGraph(side), selected.localId, node?.kind,
        { hierarchyContext: side ? null : readHierarchyContext(), occurrencePath: selected.occurrencePath });
      if (!inspection) return false;
      const label = inspection.summary.find(([key]) => key === "Name")[1];
      const identity = { kind: "port", id: selected.localId, label,
        ref: { name: selected.localId, occurrencePath: selected.occurrencePath } };
      inspectAnalysis?.(side, null);
      if (!side) updateCellDefinitionControls(null);
      const details = readDetails();
      details.className = "details-block";
      details.innerHTML = renderObjectDetails(inspection, readOptions(identity, side));
      bindObjectDetailsPanel(details, inspection);
      return true;
    }
  };
}
