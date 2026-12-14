import { inspectGraphNet, inspectGraphNode, inspectGraphPortGroup } from "../analysis/graphInspector.js";
import { inspectNetAttributes } from "../analysis/inspection_attributes.js";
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

export function createNetlistNodeInspection({ readGraph, readHierarchyContext, reportFailure, beginAttributes }) {
  const failures = { single: new WeakMap(), left: new WeakMap(), right: new WeakMap() };
  return function inspectNode(node, side = null) {
    const graph = readGraph(side);
    const attributes = beginAttributes?.(graph, side, {
      moduleName: graph?.moduleName, nodeId: node?.id, span: node?.ref?.span
    });
    const reported = failures[side || "single"];
    let failed = false;
    const inspection = inspectGraphNode(graph, node, {
      onAttributesFailure: attributes?.onAttributesFailure,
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
    if (readGraph(side) !== graph) return null;
    attributes?.finish();
    if (!failed) reported.get(graph)?.delete(node?.id);
    return inspection;
  };
}

export function createNetlistFanoutInspection({ readGraph, readDisplayGraph, readHierarchyContext, reportFailure, beginAttributes }) {
  const reportedFailures = { single: new WeakMap(), left: new WeakMap(), right: new WeakMap() };
  return function inspectFanout(node, side = null) {
    const graph = readGraph(side);
    const displayed = readDisplayGraph(side);
    const current = () => readDisplayGraph(side) === displayed && readGraph(side) === graph;
    const failures = reportedFailures[side || "single"];
    const scope = displayed || node;
    const attributes = beginAttributes?.(scope, side, {
      moduleName: displayed?.moduleName, nodeId: node.id, netName: node.ref?.name
    });
    const options = { hierarchyContext: side ? null : readHierarchyContext(), onAttributesFailure: attributes?.onAttributesFailure };
    try {
      const inspection = inspectGraphNode(displayed, node, options);
      if (!current()) return null;
      attributes?.finish();
      failures.get(scope)?.delete(node.id);
      return inspection;
    } catch (error) {
      if (!current()) return null;
      if (!failures.has(scope)) failures.set(scope, new Set());
      if (!failures.get(scope).has(node.id)) {
        failures.get(scope).add(node.id);
        writeProcessLogSafely(reportFailure, {
          operation: "netlist.inspector.fanout-hub", code: "netlist.fanout-hub-connections-unavailable",
          side, moduleName: displayed?.moduleName, nodeId: node.id, netName: node.ref?.name, error,
          outcome: "logical net connections retained"
        });
      }
      const inspection = inspectGraphNet(graph, node.ref?.name, options);
      if (!current()) return null;
      attributes?.finish();
      return inspection;
    }
  };
}

export function createNetlistNetInspection({ readGraph, readDisplayGraph, readDetails, readOptions, readHierarchyContext, beginAttributes,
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
    const attributes = beginAttributes?.(graph, side, {
      moduleName: graph?.moduleName, netName, signalRange: trunk?.logicalSignalRange || signalRange
    });
    const inspection = trunk ? inspectNetlistAdapterTrunk(displayed, graph, trunk, attributes, (error) => {
      const failures = reportedBusTrunkFailures[side || "single"];
      if (failures.has(trunk)) return;
      failures.add(trunk);
      logBusTrunkInspectionFailure?.({
        operation: "netlist.inspector.bus-trunk", code: "netlist.bus-trunk-mapping-unavailable", error,
        side, moduleName: displayed.moduleName, netName, adapterId: trunk.busAdapterNodeId,
        outcome: "connection endpoints retained"
      });
    }) : inspectGraphNet(graph, netName, {
      onAttributesFailure: attributes?.onAttributesFailure,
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
    if (readGraph(side) !== graph || readDisplayGraph(side) !== displayed) return;
    attributes?.finish();
    const canRoute = !trunk && !signalRange && (logicalNet || graph?.unroutedNets?.includes(netName));
    renderNetInspection({ details: readDetails(), inspection, netName, side, signalRange: trunk?.logicalSignalRange || signalRange,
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
  const inspection = { kind: "net", attributeState: "not-queried", summary, connections: [] };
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

function inspectNetlistAdapterTrunk(graph, fullGraph, trunk, attributes, onFailure) {
  let inspection = inspectGraphNet(graph, trunk.net, { skipAttributes: true });
  const signalRange = trunk.logicalSignalRange;
  if (signalRange && fullGraph) {
    inspection = { ...inspection, ...inspectNetAttributes(fullGraph, signalRange,
      { onAttributesFailure: attributes?.onAttributesFailure }) };
  }
  try {
    const adapter = graph.nodes.find(node => node.id === trunk.busAdapterNodeId);
    const adapterInspection = inspectNetlistBusAdapter(graph, adapter);
    if (!adapterInspection) throw new Error("Bus adapter for the selected connection is unavailable");
    inspection = { ...inspection, busMapping: adapterInspection.busMapping,
      signal: adapterInspection.signal || inspection.signal };
    if (signalRange && fullGraph) {
      const expressions = new Set(fullGraph.nodes.filter(node => node.operatorInfo?.origin === "expression").map(node => node.id));
      if (expressions.size) {
        const logical = inspectGraphNet(fullGraph, trunk.net, { signalRange, summarizeConnections: true, skipAttributes: true });
        if (logical.definitionPresentation) {
          const drivers = (logical.connectionSummaries ?? logical.connections).filter(row => row.pin === "driver" &&
            row.peerTargets.some(target => expressions.has(target.id)));
          inspection = { ...inspection, definitionRows: logical.definitionRows, definitionPresentation: logical.definitionPresentation,
            definitionDisplay: logical.definitionDisplay,
            connections: [...inspection.connections, ...drivers] };
        }
      }
    }
  } catch (error) {
    writeProcessLogSafely(onFailure, error);
  }
  return inspection;
}

function renderNetInspection({ details, inspection, netName, netTiming, side, signalRange, netRouting,
  readOptions, onRoutingChange }) {
  const canRoute = netRouting && netName;
  const label = inspection.summary.find(([key]) => key === "Name")?.[1] || netName;
  const identity = { kind: "net", id: netName, label, ref: { name: netName } };
  details.className = "details-block";
  details.innerHTML = `${renderObjectDetails(inspection, {
    ...readOptions(identity, side, signalRange),
    connectionTools: canRoute ? renderNetRoutingPanel(netRouting.isEnabled(netName, side)) : ""
  })}${renderNetTimingPanel(netTiming)}`;
  bindObjectDetailsPanel(details, inspection);
  if (canRoute) bindNetRoutingPanel(details, (enabled) => {
    netRouting.setEnabled(netName, enabled, side);
    onRoutingChange();
  });
}

export function createNetlistPortInspection({ readSelection, readGraph, readHierarchyContext, readOptions, beginAttributes,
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
      const graph = readGraph(side);
      const attributes = beginAttributes?.(graph, side, {
        moduleName: graph?.moduleName, portName: selected.localId, occurrencePath: selected.occurrencePath
      });
      const inspection = inspectGraphPortGroup(graph, selected.localId, node?.kind,
        { hierarchyContext: side ? null : readHierarchyContext(), occurrencePath: selected.occurrencePath,
          onAttributesFailure: attributes?.onAttributesFailure });
      if (readGraph(side) !== graph) return true;
      if (!inspection) return false;
      attributes?.finish();
      const label = inspection.summary.find(([key]) => key === "Name")[1];
      const identity = { kind: "port", id: selected.localId, label,
        ref: { name: selected.localId, occurrencePath: selected.occurrencePath } };
      inspectAnalysis?.(side, null);
      updateCellDefinitionControls(null);
      const details = readDetails();
      details.className = "details-block";
      details.innerHTML = renderObjectDetails(inspection, readOptions(identity, side));
      bindObjectDetailsPanel(details, inspection);
      return true;
    }
  };
}
