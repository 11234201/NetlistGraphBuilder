import { renderDefinitionRows as statsRows } from "../ui/html.js";
import { renderModuleAttributesSummary } from "../ui/attributesPanel.js";

export function renderInspectorStats({ compare, currentModule, graph, timing }, elements, { readCompareSource, beginAttributes }) {
  function moduleSummary(side, sideGraph, moduleName) {
    const operation = beginAttributes(sideGraph || (side ? compare : currentModule), side, { moduleName });
    try {
      const selected = side ? readCompareSource(side).modules?.find(item => item.name === moduleName) : currentModule;
      const attributes = selected?.attributes ?? sideGraph?.moduleAttributes ?? [];
      return { name: moduleName, displayName: selected?.displayName || sideGraph?.moduleDisplayName, attributes };
    } catch (error) {
      operation.onAttributesFailure(error);
      return { name: moduleName, attributeState: "unavailable" };
    } finally {
      operation.finish();
    }
  }
  function renderSingleAttributes() {
    if (!elements.moduleAttributes) return;
    const selected = currentModule || graph ? moduleSummary(null, graph, currentModule?.name || graph?.moduleName) : null;
    elements.moduleAttributes.innerHTML = renderModuleAttributesSummary({ currentModule: selected });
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
    if (elements.moduleAttributes) {
      const leftGraph = compare.fullGraphs?.left || compare.graphs?.left;
      const rightGraph = compare.fullGraphs?.right || compare.graphs?.right;
      elements.moduleAttributes.innerHTML = renderModuleAttributesSummary({
        compareActive: true,
        leftModule: moduleSummary("left", leftGraph, compare.leftModuleName),
        rightModule: moduleSummary("right", rightGraph, compare.rightModuleName)
      });
    }
    return;
  }
  const module = currentModule;
  if (!module || !graph) {
    elements.stats.innerHTML = statsRows([
      ["Module", module?.displayName || "-"],
      ["Layout", "Pending"]
    ]);
    renderSingleAttributes();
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
  renderSingleAttributes();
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
