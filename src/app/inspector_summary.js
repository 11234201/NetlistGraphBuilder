import { renderDefinitionRows as statsRows } from "../ui/html.js";
import { mountModuleAttributes } from "../ui/attributesPanel.js";

// Navigator pages belong to the module occurrence, independently of the
// selected object and independently of the other side of a comparison.
export function readModuleAttributePanel({ compare, currentModule, graph, occurrenceContext }, { readCompareSource, beginAttributes }) {
  const identities = {};
  function moduleSummary(side) {
    const key = side || "single";
    const sideGraph = side ? compare.fullGraphs?.[side] || compare.graphs?.[side] : graph;
    const context = { moduleName: side ? compare[side + "ModuleName"] : currentModule?.name };
    const operation = beginAttributes(sideGraph || (side ? compare : currentModule), side, context);
    try {
      const source = readCompareSource(side);
      const scope = source?.scope ?? (side ? null : occurrenceContext);
      context.moduleName ||= scope?.moduleName || sideGraph?.moduleName;
      const { moduleName } = context;
      context.documentId = source?.document?.documentId;
      context.documentRevision = source?.document?.sourceRevision ?? scope?.sourceRevision;
      context.rootModuleName = scope?.rootModuleName || moduleName;
      context.occurrencePath = scope?.occurrencePath || [];
      identities[key] = JSON.stringify([key, source?.sourceIdentity, context.documentId, context.documentRevision,
        context.rootModuleName, moduleName, context.occurrencePath]);
      const selected = !side && currentModule ? currentModule : source?.modules?.find(item => item.name === moduleName);
      const matchingGraph = sideGraph?.moduleName && sideGraph.moduleName !== moduleName ? null : sideGraph;
      return { name: moduleName, displayName: selected?.displayName || matchingGraph?.moduleDisplayName,
        attributes: selected?.attributes ?? matchingGraph?.moduleAttributes ?? [] };
    } catch (error) {
      operation.onAttributesFailure(error);
      identities[key] = JSON.stringify([key, context.moduleName, "unavailable"]);
      return { name: context.moduleName, attributeState: "unavailable" };
    } finally {
      operation.finish();
    }
  }
  const options = compare.active
    ? { compareActive: true, leftModule: moduleSummary("left"), rightModule: moduleSummary("right") }
    : { currentModule: currentModule || graph ? moduleSummary(null) : null };
  return { options, identities };
}

export function renderInspectorStats(state, elements, queries) {
  const { compare, currentModule, graph, timing } = state;
  if (elements.moduleAttributes) {
    const { options, identities } = readModuleAttributePanel(state, queries);
    mountModuleAttributes(elements.moduleAttributes, options, identities);
  }
  if (compare.active && compare.analysis) {
    const { left, right, delta, unmatchedPorts, unmatchedNets } = compare.analysis;
    const pair = (a, b) => `${a} / ${b}`;
    elements.stats.innerHTML = statsRows([
      ["Cells A/B", pair(left.cells, right.cells)],
      ["Cell delta", signed(delta.cells)],
      ["Depth A/B", pair(left.logicDepth, right.logicDepth)],
      ["Depth delta", signed(delta.logicDepth)],
      ["Max fanout A/B", pair(left.maxFanout, right.maxFanout)],
      ["Fanout delta", signed(delta.maxFanout)],
      ["Gate kinds A", formatGateKinds(left.gateKinds)],
      ["Gate kinds B", formatGateKinds(right.gateKinds)],
      ["Unmatched ports", unmatchedPorts.length],
      ["Unmatched nets A/B", pair(unmatchedNets.left.length, unmatchedNets.right.length)]
    ]);
    return;
  }
  const module = currentModule;
  if (!module || !graph) {
    elements.stats.innerHTML = statsRows([
      ["Module", module?.displayName || "-"],
      ["Layout", "Pending"]
    ]);
    return;
  }
  elements.stats.innerHTML = statsRows([
    ["Module", module.displayName],
    ["Ports", graph.stats.ports],
    ["Nets", graph.stats.nets],
    ["Cells", graph.stats.cells],
    ["Assigns", graph.stats.assigns],
    ["Timing inst", timing?.instanceCount || 0],
    ["Graph nodes", graph.nodes.length],
    ["Graph edges", graph.edges.length]
  ]);
}

export function signed(value) { return value > 0 ? `+${value}` : String(value); }

export function formatGateKinds(counts) { return Object.entries(counts).map(([kind, count]) => `${kind}:${count}`).join(", ") || "-"; }

export function renderInspectorDiagnostics({ design, graph, compare }, list) {
  const diagnostics = [
    ...(design?.diagnostics || []),
    ...(compare.active ? [] : (graph?.diagnostics || [])),
    ...(compare.active ? (compare.graphs?.left?.diagnostics || []) : []),
    ...(compare.active ? (compare.graphs?.right?.diagnostics || []) : [])
  ];

  list.innerHTML = "";
  if (diagnostics.length === 0) {
    const item = document.createElement("li");
    item.textContent = "No diagnostics";
    list.append(item);
    return;
  }

  for (const diagnostic of diagnostics) {
    const item = document.createElement("li");
    item.textContent = diagnostic.message;
    list.append(item);
  }
}
