import { projectConnectionInspection } from "../domains/netlist/connection_inspection.js";
import { inspectGraphNet, inspectGraphNode, inspectGraphPortGroup } from "../analysis/graphInspector.js";
import { inspectNetAttributes } from "../analysis/inspection_attributes.js";
import { findGraphNodeById, findGraphNodeByName, findGraphSyntheticBusTrunk, resolveGraphSignalRange } from "../domains/netlist/graph_object_refs.js";
import { inspectNetlistBusAdapter } from "../domains/netlist/netlist_bus_adapter_inspection.js";
import { adapterTrunk, busAdapterNode, busSelection, resolveBusSignalIdentity, withBusIdentity } from "../domains/netlist/bus_signal_identity.js";
import { graphNetEdges } from "../analysis/inspector_graph_index.js";
import { mountObjectDetails } from "../ui/objectDetailsPanel.js";
import { bindNetRoutingPanel, renderNetRoutingPanel } from "../ui/net_routing_panel.js";
import { renderNetTimingPanel } from "../ui/timingPanel.js";
import { escapeHtml } from "../ui/html.js";
import { createInspectionDetailWarnings as inspectionWarnings } from "./attribute_inspection_log.js";

export function findPositionedInspectionNode(displayGraph, node) {
  const displayed = findGraphNodeById(displayGraph, node?.id);
  return Number.isFinite(displayed?.width) && Number.isFinite(displayed?.height) ? displayed : null;
}

export function createNetlistNodeInspection({ readGraph, readDisplayGraph, readHierarchyContext, reportFailure, beginAttributes }) {
  const warnings = inspectionWarnings(reportFailure);
  return function inspectNode(node, side = null, hierarchyContext = readHierarchyContext(side)) {
    const graph = readGraph(side), displayGraph = readDisplayGraph?.(side);
    const context = { moduleName: graph?.moduleName, nodeId: node.id, span: node.ref?.span };
    const attributes = beginAttributes?.(graph, side, context);
    let failure;
    const inspection = inspectGraphNode(graph, node, {
      hierarchyContext, displayGraph, onAttributesFailure: attributes?.onAttributesFailure,
      onPinSignalsFailure(error) { failure = { error }; }
    });
    if (readGraph(side) !== graph || readDisplayGraph?.(side) !== displayGraph) return null;
    attributes?.finish();
    const key = [side, node.id];
    if (!failure) warnings.recover(graph, key);
    else warnings.warn(graph, key, failure.error, {
      operation: "netlist.inspector.pin-signals", code: "netlist.pin-signals-unavailable",
      side, ...context, outcome: "individual pin connections retained"
    });
    return inspection;
  };
}

export function createNetlistFanoutInspection({ readGraph, readDisplayGraph, readHierarchyContext, reportFailure, beginAttributes }) {
  const warnings = inspectionWarnings(reportFailure);
  return function inspectFanout(node, side = null) {
    const graph = readGraph(side);
    const displayed = readDisplayGraph(side);
    const current = () => readDisplayGraph(side) === displayed && readGraph(side) === graph;
    const scope = displayed || node, key = [side, node.id];
    const context = { moduleName: displayed?.moduleName, nodeId: node.id, netName: node.ref?.name };
    const attributes = beginAttributes?.(scope, side, context);
    const options = { hierarchyContext: readHierarchyContext?.(side), onAttributesFailure: attributes?.onAttributesFailure };
    let inspection;
    try {
      inspection = inspectGraphNode(displayed, node, options);
      if (current()) warnings.recover(scope, key);
    } catch (error) {
      if (!current()) return null;
      warnings.warn(scope, key, error, {
        operation: "netlist.inspector.fanout-hub", code: "netlist.fanout-hub-connections-unavailable",
        side, ...context, outcome: "logical net connections retained"
      });
      inspection = inspectGraphNet(graph, node.ref?.name, options);
    }
    if (!current()) return null;
    attributes?.finish();
    return inspection;
  };
}

export function createNetlistAdapterInspection({ readGraph, readDisplayGraph, beginAttributes, reportIntervals, logBusTrunkInspectionFailure }) {
  const warnings = inspectionWarnings(logBusTrunkInspectionFailure);
  return function inspectAdapter(node, side) {
    const graph = readGraph(side), display = readDisplayGraph(side);
    const adapter = inspectNetlistBusAdapter(display, node);
    const trunk = adapter && adapterTrunk(display, node);
    if (!trunk) return adapter;
    const context = { moduleName: graph?.moduleName, nodeId: node.id, netName: trunk.net, signalRange: trunk.logicalSignalRange };
    const attributes = beginAttributes?.(graph, side, context);
    let result = { ...adapter, busIdentity: { copyName: null, segments: [] } }, failure, logical;
    try {
      const identity = resolveBusSignalIdentity(display, trunk);
      if (identity) result.busIdentity = { ...identity, segments: [] };
      const signalRange = identity?.queryRange;
      logical = signalRange && graph ? inspectGraphNet(graph, trunk.net, {
        signalRange, onAttributesFailure: attributes?.onAttributesFailure
      }) : null;
      if (logical) {
        const { attributes, attributeState, attributeCoverage, attributeOrigins } = logical;
        result = { ...result, attributes, attributeState, attributeCoverage, attributeOrigins };
      }
      result = withBusIdentity(result, identity, logical, display);
    } catch (error) { failure = { error }; }
    if (readGraph(side) !== graph || readDisplayGraph(side) !== display) return null;
    attributes?.finish();
    if (logical) reportIntervals?.(graph, side, logical, context);
    const key = [side, node.id];
    if (failure) warnings.warn(display, key, failure.error, {
      operation: "netlist.inspector.bus-trunk", code: "netlist.bus-trunk-mapping-unavailable",
      side, ...context, adapterId: node.id, outcome: "adapter mapping retained"
    });
    else warnings.recover(display, key);
    return result;
  };
}

export function createNetlistNetInspection({ readGraph, readDisplayGraph, readDetails, readOptions, readHierarchyContext, beginAttributes, reportIntervals,
  onSelection, onFocusGlue, netRouting, logBusTrunkInspectionFailure, logConnectionSummaryFailure, inspectNet = inspectGraphNet }) {
  const trunkWarnings = inspectionWarnings(logBusTrunkInspectionFailure);
  const summaryWarnings = inspectionWarnings(logConnectionSummaryFailure);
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
    const identity = !trunk && busSelection(displayed, netName);
    const logicalNet = !trunk && graph && graphNetEdges(graph, netName).length > 0;
    const signalRange = trunk ? trunk.logicalSignalRange : graph && !logicalNet
      ? identity?.queryRange || resolveGraphSignalRange(graph, netName) : null;
    const context = { moduleName: graph?.moduleName, netName, signalRange };
    const attributes = beginAttributes?.(graph, side, context);
    let summaryFailure, trunkFailure;
    const readLogical = () => inspectNet(graph, netName, {
      signalRange, hierarchyContext: trunk ? null : readHierarchyContext?.(side), summarizeConnections: true,
      skipAttributes: Boolean(trunk), onAttributesFailure: attributes?.onAttributesFailure,
      onSummaryFailure(error) { summaryFailure = { error }; }
    });
    const logical = !trunk && readLogical();
    const inspection = trunk ? inspectNetlistAdapterTrunk(displayed, graph, trunk, attributes, readLogical,
      error => { trunkFailure = { error }; }) : projectConnectionInspection(withBusIdentity(logical, identity, logical, displayed));
    if (readGraph(side) !== graph || readDisplayGraph(side) !== displayed) return;
    attributes?.finish();
    reportIntervals?.(graph, side, inspection, context);
    const key = [side, netName];
    if (trunkFailure) trunkWarnings.warn(displayed, key, trunkFailure.error, {
      operation: "netlist.inspector.bus-trunk", code: "netlist.bus-trunk-mapping-unavailable",
      side, moduleName: displayed.moduleName, netName, adapterId: trunk.busAdapterNodeId, outcome: "connection endpoints retained"
    });
    else if (trunk) trunkWarnings.recover(displayed, key);
    if (summaryFailure) summaryWarnings.warn(graph, key, summaryFailure.error, {
      operation: "netlist.inspector.connection-summary", code: "netlist.connection-summary-unavailable",
      side, ...context, outcome: "exact connection rows retained"
    });
    else if (!trunkFailure) summaryWarnings.recover(graph, key);
    const canRoute = !trunk && !signalRange && (logicalNet || graph?.unroutedNets?.includes(netName));
    renderNetInspection({ details: readDetails(), inspection, netName, side, signalRange,
      netTiming: trunk ? null : graph?.netTiming?.[netName], netRouting: canRoute ? netRouting : null,
      readOptions, onRoutingChange: () => renderNetSelection(netName, side) });
  };
}

function renderOverviewConnection(details, fullGraph, displayed, edge, side, readOptions, onFocusGlue) {
  const { kind, targetPin, signalCount, bitWidth, signals, minGlueDepth, maxGlueDepth, glueCellCount, glueCellSampleIds } = edge.overviewSummary;
  const glue = kind === "glue";
  const name = key => displayed.nodes.find(node => node.id === key)?.label || key;
  const summary = [
    ["Connection", glue ? "Glue-abstracted" : "Direct"],
    ["Source", name(edge.source)], ["Target", name(edge.target)],
    ...(targetPin ? [["Target pin", targetPin]] : []),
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
  const label = !glue && targetPin && bitWidth === 1 ? signals[0].label : edge.label;
  mountObjectDetails(details, inspection, {
    ...readOptions({ kind: "net", id: edge.net, label }, side),
    connectionContent: `<div data-hierarchy-overview-connection="${kind}">${signalList}${glueList}</div>`
  });
  details.querySelector("[data-focus-hierarchy-glue]")?.addEventListener("click", async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try { await onFocusGlue(edge, side, displayed); }
    finally { if (button.isConnected) button.disabled = false; }
  });
}

function inspectNetlistAdapterTrunk(graph, fullGraph, trunk, attributes, readLogical, onFailure) {
  let logical;
  let inspection = inspectGraphNet(graph, trunk.net, { skipAttributes: true });
  inspection.busIdentity = { copyName: null, segments: [] };
  const signalRange = trunk.logicalSignalRange;
  if (signalRange && fullGraph) {
    inspection = { ...inspection, ...inspectNetAttributes(fullGraph, signalRange,
      { onAttributesFailure: attributes?.onAttributesFailure }) };
  }
  try {
    const adapter = busAdapterNode(graph, trunk);
    const adapterInspection = inspectNetlistBusAdapter(graph, adapter);
    if (!adapterInspection) throw new Error("Bus adapter for the selected connection is unavailable");
    inspection = { ...inspection, busMapping: adapterInspection.busMapping,
      signal: adapterInspection.signal || inspection.signal };
    const identity = resolveBusSignalIdentity(graph, trunk);
    // Keep a safe label and copy action if a later query fails. The
    // failed query must not lend formulas or links to the fallback.
    inspection.busIdentity = { ...identity, segments: [] };
    if (signalRange && fullGraph) logical = readLogical();
    inspection = withBusIdentity(inspection, identity, logical, graph);
  } catch (error) {
    onFailure(error);
  }
  return projectConnectionInspection(inspection, { displaySegment: true, logical });
}

function renderNetInspection({ details, inspection, netName, netTiming, side, signalRange, netRouting,
  readOptions, onRoutingChange }) {
  const canRoute = netRouting && netName;
  const label = inspection.summary.find(([key]) => key === "Name")?.[1] || netName;
  const identity = { kind: "net", id: netName, label, ref: { name: netName } };
  mountObjectDetails(details, inspection, {
    ...readOptions(identity, side, signalRange),
    connectionTools: canRoute ? renderNetRoutingPanel(netRouting.isEnabled(netName, side)) : ""
  }, renderNetTimingPanel(netTiming));
  if (canRoute) bindNetRoutingPanel(details, (enabled) => {
    netRouting.setEnabled(netName, enabled, side);
    onRoutingChange();
  });
}

export function createNetlistPortInspection({ readGraph, readDisplayGraph, readHierarchyContext, readOptions, beginAttributes,
  readDetails, onSelection }) {
  return {
    resolveSource(side, node, selected) {
      return selected && selected.kind !== "net"
        ? findGraphNodeByName(readGraph(side), selected.kind, selected.localId, selected.occurrencePath) || node : node;
    },
    renderGroup(side, node, selected) {
      if (!selected || !["port", "input", "output"].includes(selected.kind)) return false;
      const graph = readGraph(side), displayGraph = readDisplayGraph?.(side);
      const attributes = beginAttributes?.(graph, side, {
        moduleName: graph?.moduleName, portName: selected.localId, occurrencePath: selected.occurrencePath
      });
      const inspection = inspectGraphPortGroup(graph, selected.localId, node?.kind,
        { hierarchyContext: readHierarchyContext?.(side), occurrencePath: selected.occurrencePath, displayGraph,
          onAttributesFailure: attributes?.onAttributesFailure });
      if (readGraph(side) !== graph || readDisplayGraph?.(side) !== displayGraph) return true;
      if (!inspection) return false;
      attributes?.finish();
      const label = inspection.summary.find(([key]) => key === "Name")[1];
      const identity = { kind: "port", id: selected.localId, label,
        ref: { name: selected.localId, occurrencePath: selected.occurrencePath } };
      onSelection(side);
      mountObjectDetails(readDetails(), projectConnectionInspection(inspection), readOptions(identity, side, undefined, selected));
      return true;
    }
  };
}
