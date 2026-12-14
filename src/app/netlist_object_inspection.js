import { inspectGraphNet, inspectGraphNode, inspectGraphPortGroup } from "../analysis/graphInspector.js";
import { findGraphNodeById, findGraphNodeByName, findGraphSyntheticBusTrunk, resolveGraphSignalRange } from "../domains/netlist/graph_object_refs.js";
import { inspectNetlistBusAdapter } from "../domains/netlist/netlist_bus_adapter_inspection.js";
import { bindObjectDetailsPanel, renderObjectDetails } from "../ui/objectDetailsPanel.js";
import { bindNetRoutingPanel, renderNetRoutingPanel } from "../ui/net_routing_panel.js";
import { renderNetTimingPanel } from "../ui/timingPanel.js";
import { escapeHtml } from "../ui/html.js";
import { writeProcessLogSafely } from "./processLog.js";

export function findPositionedInspectionNode(displayGraph, node) {
  const displayed = findGraphNodeById(displayGraph, node?.id);
  return Number.isFinite(displayed?.width) && Number.isFinite(displayed?.height) ? displayed : null;
}

export function createNetlistNodeInspection({ readGraph, readHierarchyContext, reportFailure }) {
  const failures = { single: new WeakMap(), left: new WeakMap(), right: new WeakMap() };
  return function inspectNode(node, side = null) {
    const graph = readGraph(side);
    const reported = failures[side || "single"];
    let failed = false;
    const inspection = inspectGraphNode(graph, node, {
      hierarchyContext: readHierarchyContext(side),
      onPinSignalsFailure(error) {
        failed = true;
        if (error?.name === "AbortError" || error?.code === "CANCELLED" || reported.get(graph)?.has(node.id)) return;
        if (graph) {
          if (!reported.has(graph)) reported.set(graph, new Set());
          reported.get(graph).add(node.id);
        }
        writeProcessLogSafely(reportFailure, {
          operation: "netlist.inspector.pin-signals", code: "netlist.pin-signals-unavailable",
          side, moduleName: graph?.moduleName, nodeId: node.id, span: node.ref?.span, error,
          outcome: "individual pin connections retained"
        });
      }
    });
    if (!failed) reported.get(graph)?.delete(node?.id);
    return inspection;
  };
}

export function createNetlistFanoutInspection({ readGraph, readDisplayGraph, readHierarchyContext, reportFailure }) {
  const reportedFailures = { single: new WeakMap(), left: new WeakMap(), right: new WeakMap() };
  return function inspectFanout(node, side = null) {
    if (node?.kind !== "hub") return null;
    const displayed = readDisplayGraph(side);
    const failures = reportedFailures[side || "single"];
    const scope = displayed || node;
    const options = { hierarchyContext: side ? null : readHierarchyContext() };
    try {
      const inspection = inspectGraphNode(displayed, node, options);
      failures.get(scope)?.delete(node.id);
      return inspection;
    } catch (error) {
      if (!failures.has(scope)) failures.set(scope, new Set());
      if (!failures.get(scope).has(node.id)) {
        failures.get(scope).add(node.id);
        writeProcessLogSafely(reportFailure, {
          operation: "netlist.inspector.fanout-hub", code: "netlist.fanout-hub-connections-unavailable",
          side, moduleName: displayed?.moduleName, nodeId: node.id, netName: node.ref?.name, error,
          outcome: "logical net connections retained"
        });
      }
      return inspectGraphNet(readGraph(side), node.ref?.name, options);
    }
  };
}

export function createNetlistNetInspection({ readGraph, readDisplayGraph, readDetails, readOptions, readHierarchyContext,
  onSelection, onFocusGlue, netRouting, logBusTrunkInspectionFailure, logConnectionSummaryFailure }) {
  const reportedBusTrunkFailures = { single: new WeakSet(), left: new WeakSet(), right: new WeakSet() };
  const reportedSummaryFailures = { single: new WeakSet(), left: new WeakSet(), right: new WeakSet() };
  return function renderNetSelection(netName, side = null) {
    onSelection(side);
    const graph = readGraph(side);
    const displayed = readDisplayGraph(side);
    const overview = displayed?.view?.mode === "hierarchy-overview" &&
      displayed.edges.find(edge => edge.net === netName && edge.overviewSummary);
    if (overview) {
      renderOverviewConnection(readDetails(), graph, displayed, overview, side, readOptions, onFocusGlue);
      return;
    }
    const trunk = findGraphSyntheticBusTrunk(displayed, netName);
    const logicalNet = !trunk && graph?.edges.some(edge => edge.net === netName);
    const signalRange = graph && !trunk && !logicalNet ? resolveGraphSignalRange(graph, netName) : null;
    const inspection = trunk ? inspectNetlistAdapterTrunk(displayed, graph, trunk, (error) => {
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

function renderOverviewConnection(details, fullGraph, displayed, edge, side, readOptions, onFocusGlue) {
  const { kind, signalCount, bitWidth, signals, minGlueDepth, maxGlueDepth, glueCellCount, glueCellSampleIds } = edge.overviewSummary;
  const glue = kind === "glue";
  const name = key => displayed.nodes.find(node => node.id === key)?.label || key;
  const summary = [
    ["Connection", glue ? "Glue-abstracted" : "Direct"],
    ["Source", name(edge.source)], ["Target", name(edge.target)],
    ["Signals", signalCount], [glue ? "Estimated bit width" : "Bit width", bitWidth]
  ];
  if (glue) summary.push(["Glue levels", `${minGlueDepth}–${maxGlueDepth}`], ["Glue cells", glueCellCount]);
  const sampleIds = new Set(glueCellSampleIds);
  const samples = new Map((fullGraph?.nodes || []).filter(node => sampleIds.has(node.id)).map(node => [node.id, node.label]));
  const signalList = `<details class="connection-section" ${signalCount > 8 ? "" : "open"}><summary>Signals</summary>
    <ul>${signals.map(signal => `<li><code>${escapeHtml(signal.label)}</code> · ${escapeHtml(signal.bitWidth)} bit${signal.bitWidth === 1 ? "" : "s"}</li>`).join("")}</ul></details>`;
  const glueList = !glue ? "" : `<div class="connection-section"><h3>Glue cell samples</h3>
    <ul>${glueCellSampleIds.map(id => `<li><code>${escapeHtml(samples.get(id) || id)}</code></li>`).join("")}</ul>
    ${onFocusGlue && glueCellSampleIds.length ? '<button type="button" class="mini-button" data-focus-hierarchy-glue>Focus glue logic</button>' : ""}</div>`;
  const inspection = { kind: "net", summary, connections: [] };
  details.className = "details-block";
  details.innerHTML = renderObjectDetails(inspection, {
    ...readOptions({ kind: "net", id: edge.net, label: edge.label }, side),
    connectionContent: `<div data-hierarchy-overview-connection="${kind}">${signalList}${glueList}</div>`
  });
  bindObjectDetailsPanel(details, inspection);
  details.querySelector("[data-focus-hierarchy-glue]")?.addEventListener("click", async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try { await onFocusGlue(edge, side, displayed); }
    finally { if (button.isConnected) button.disabled = false; }
  });
}

function inspectNetlistAdapterTrunk(graph, fullGraph, trunk, onFailure) {
  let inspection = inspectGraphNet(graph, trunk.net);
  try {
    const adapter = graph.nodes.find(node => node.id === trunk.busAdapterNodeId);
    const adapterInspection = inspectNetlistBusAdapter(graph, adapter);
    if (!adapterInspection) throw new Error("Bus adapter for the selected connection is unavailable");
    inspection = { ...inspection, busMapping: adapterInspection.busMapping,
      signal: adapterInspection.signal || inspection.signal };
    const signalRange = trunk.logicalSignalRange;
    if (signalRange && fullGraph) {
      const expressions = new Set(fullGraph.nodes.filter(node => node.operatorInfo?.origin === "expression").map(node => node.id));
      if (expressions.size) {
        const logical = inspectGraphNet(fullGraph, trunk.net, { signalRange, summarizeConnections: true });
        if (logical.definitionPresentation) {
          const drivers = (logical.connectionSummaries ?? logical.connections).filter(row => row.pin === "driver" &&
            row.peerTargets.some(target => expressions.has(target.id)));
          inspection = { ...inspection, definitionRows: logical.definitionRows, definitionPresentation: logical.definitionPresentation,
            connections: [...inspection.connections, ...drivers] };
        }
      }
    }
  } catch (error) {
    writeProcessLogSafely(onFailure, error);
  }
  return inspection;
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
