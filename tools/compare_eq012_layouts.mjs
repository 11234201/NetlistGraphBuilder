import { mkdir, readFile, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { buildModuleWorkspace } from "../src/app/moduleWorkspace.js";
import { ElkLayoutProvider } from "../src/layout/elkLayoutProvider.js";
import { getLayoutProvider } from "../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../src/layout/providerDefaults.js";
import { analyzeLayoutQuality } from "../src/layout/layoutQuality.js";
import { validateLayoutGraph } from "../src/layout/layoutValidator.js";
import { getNetGroupKey } from "../src/layout/layoutTopology.js";
import { summarizeControlledSinkSpacing } from "../src/layout/layered/branchPlacementMetrics.js";
import { summarizeFocusedFaninTreeBlocks } from "../src/layout/layered/focusedTreeBlocks.js";
import { parseVerilog } from "../src/parser/verilogParser.js";
import Elk from "../vendor/elkjs-0.11.1/lib/elk.bundled.js";
import { renderSchematicSvg } from "../src/domains/netlist/netlist_scene.js";
import { createStandaloneSvg } from "../src/render/svgExport.js";

const argumentsList = process.argv.slice(2);
const fixtureArgument = parseStringArgument(argumentsList, "--fixture=");
const fixturePath = fixtureArgument
  ? resolve(fixtureArgument)
  : fileURLToPath(new URL("../tests/fixtures/mapped/equal/eq_012_mapped.v", import.meta.url));
const source = await readFile(fixturePath, "utf8");
const design = parseVerilog(source);
const module = design.modules.find((item) => item.name === "tc") || design.modules[0];
const layoutPolicy = parseLayoutPolicy(argumentsList);
const scenario = parseScenario(argumentsList, layoutPolicy);
const providers = [
  getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID),
  new ElkLayoutProvider({ elkFactory: () => new Elk() })
];
const reports = [];
const positionedGraphs = [];

for (const provider of providers) {
  const startedAt = performance.now();
  const workspace = await buildModuleWorkspace({
    module,
    viewMode: "focused",
    ...scenario.focusOptions,
    faninDepth: scenario.faninDepth,
    fanoutDepth: scenario.fanoutDepth,
    useFanoutHubs: true,
    collapseLargeGroups: false,
    layoutProvider: provider,
    layoutPolicy
  });
  positionedGraphs.push(workspace.graph);
  reports.push(summarizeWorkspace(provider, workspace, performance.now() - startedAt));
}

const report = {
  scenario: {
    fixture: relative(process.cwd(), fixturePath).replaceAll("\\", "/"),
    module: module?.name || null,
    ...scenario.reportFocus,
    faninDepth: scenario.faninDepth,
    fanoutDepth: scenario.fanoutDepth,
    useFanoutHubs: true,
    collapseLargeGroups: false,
    layoutPolicy
  },
  providers: reports,
  placementComparison: compareProviderPlacements(positionedGraphs[0], positionedGraphs[1])
};
const svgDirectoryArgument = argumentsList.find((argument) => argument.startsWith("--write-svg-dir="));
if (svgDirectoryArgument) {
  const outputDirectory = resolve(svgDirectoryArgument.slice("--write-svg-dir=".length));
  await mkdir(outputDirectory, { recursive: true });
  for (let index = 0; index < positionedGraphs.length; index += 1) {
    const providerId = reports[index].providerId;
    const graph = positionedGraphs[index];
    const standalone = createStandaloneSvg(renderSchematicSvg(graph));
    await writeFile(
      resolve(outputDirectory, `${providerId}.svg`),
      standalone,
      "utf8"
    );
    const cropWidth = Math.min(1800, Number(graph.width) || 1800);
    const rightCrop = standalone.replace(
      /viewBox="[^"]+"/,
      `viewBox="${Math.max(0, Number(graph.width) - cropWidth)} 0 ${cropWidth} ${Number(graph.height)}"`
    );
    await writeFile(resolve(outputDirectory, `${providerId}-right.svg`), rightCrop, "utf8");
    const focusedRoot = graph.nodes.find((node) => node.isFocusedRoot === true);
    if (focusedRoot) {
      const focusWidth = Math.min(3400, Number(graph.width) || 3400);
      const focusHeight = Math.min(5200, Number(graph.height) || 5200);
      const focusX = Math.max(0, Number(focusedRoot.x) - focusWidth * 0.82);
      const focusY = Math.max(0, Number(focusedRoot.y) - focusHeight / 2);
      const focusCrop = standalone.replace(
        /viewBox="[^"]+"/,
        `viewBox="${focusX} ${focusY} ${focusWidth} ${focusHeight}"`
      );
      await writeFile(resolve(outputDirectory, `${providerId}-focus.svg`), focusCrop, "utf8");
    }
  }
}
console.log(JSON.stringify(
  argumentsList.some((argument) => argument.startsWith("--physical-net="))
    ? physicalNetReport(report, parseStringArgument(argumentsList, "--physical-net="))
    : argumentsList.some((argument) => argument.startsWith("--node-neighborhood="))
    ? nodeNeighborhoodReport(report, positionedGraphs,
      parseStringArgument(argumentsList, "--node-neighborhood="),
      parseDepthArgument(argumentsList, "--neighborhood-depth=", 2))
    : argumentsList.some((argument) => argument.startsWith("--route-kind="))
    ? routeKindReport(report, positionedGraphs, parseStringArgument(argumentsList, "--route-kind="))
    : argumentsList.includes("--route-bounds")
    ? routeBoundsReport(report, positionedGraphs)
    : argumentsList.includes("--level-bounds")
    ? levelBoundsReport(report, positionedGraphs)
    : argumentsList.includes("--branch-topology")
    ? branchTopologyReport(report, positionedGraphs)
    : argumentsList.includes("--tree-blocks")
    ? treeBlockReport(report, positionedGraphs)
    : argumentsList.includes("--branch-metrics-only")
    ? branchMetricsReport(report)
    : argumentsList.includes("--compact") ? compactReport(report) : report,
  null,
  2
));

function nodeNeighborhoodReport(report, graphs, rawNodeId, maximumDepth) {
  const nodeId = rawNodeId.includes(":") ? rawNodeId : `cell:${rawNodeId}`;
  return {
    scenario: report.scenario,
    nodeId,
    maximumDepth,
    providers: graphs.map((graph, index) => {
      const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
      const incoming = new Map();
      for (const edge of graph.edges) {
        incoming.set(edge.target, [...(incoming.get(edge.target) || []), edge]);
      }
      const queue = [{ id: nodeId, depth: 0 }];
      const visited = new Set();
      const nodes = [];
      for (let cursor = 0; cursor < queue.length; cursor += 1) {
        const current = queue[cursor];
        if (visited.has(current.id) || current.depth > maximumDepth) continue;
        visited.add(current.id);
        const node = nodeById.get(current.id);
        if (!node) continue;
        const parents = (incoming.get(current.id) || [])
          .map((edge) => ({ id: edge.source, pin: edge.targetPin || null, net: edge.net || null }))
          .sort((left, right) => compareIds(left.id, right.id));
        nodes.push({
          id: node.id,
          depth: current.depth,
          level: Number.isFinite(Number(node.level)) ? Number(node.level) : null,
          x: round(Number(node.x)),
          y: round(Number(node.y)),
          height: round(Number(node.height)),
          parents
        });
        for (const parent of parents) queue.push({ id: parent.id, depth: current.depth + 1 });
      }
      return { providerId: report.providers[index].providerId, nodes };
    })
  };
}

function treeBlockReport(report, graphs) {
  return {
    scenario: report.scenario,
    providers: graphs.map((graph, index) => ({
      providerId: report.providers[index].providerId,
      ...summarizeFocusedFaninTreeBlocks(graph.nodes, graph.edges)
    }))
  };
}

function physicalNetReport(report, net) {
  return {
    scenario: report.scenario,
    net,
    providers: report.providers.map((provider) => {
      const summary = provider.routing?.metrics?.carrierRoutingSummary;
      return {
        providerId: provider.providerId,
        topPhysicalNets: (summary?.coverage?.topPhysicalNets || [])
          .filter((entry) => String(entry.physicalNetKey).includes(`\u0000${net}`)),
        diagnostics: (summary?.diagnosticSamples || [])
          .filter((entry) => String(entry.physicalNetKey).includes(`\u0000${net}`))
      };
    })
  };
}

function routeKindReport(report, graphs, routeKind) {
  return {
    scenario: report.scenario,
    routeKind,
    providers: graphs.map((graph, index) => {
      const matchingEdges = graph.edges.filter((edge) => edge.routeKind === routeKind);
      return {
      providerId: report.providers[index].providerId,
      edgeCount: matchingEdges.length,
      netCounts: countValues(matchingEdges, (edge) => edge.net || ""),
      edges: matchingEdges
        .slice(0, 16)
        .map((edge) => ({
          id: edge.id,
          net: edge.net,
          source: edge.source,
          target: edge.target,
          strategy: edge.routeStrategy || null
        }))
      };
    })
  };
}

function routeBoundsReport(report, graphs) {
  return {
    scenario: report.scenario,
    providers: graphs.map((graph, index) => ({
      providerId: report.providers[index].providerId,
      widestEdges: graph.edges.map((edge) => ({
        id: edge.id,
        net: edge.net,
        routeKind: edge.routeKind,
        minimumX: Math.min(...(edge.points || []).map((point) => Number(point.x))),
        maximumX: Math.max(...(edge.points || []).map((point) => Number(point.x)))
      })).sort((left, right) => right.maximumX - left.maximumX).slice(0, 16)
    }))
  };
}

function levelBoundsReport(report, graphs) {
  return {
    scenario: report.scenario,
    providers: graphs.map((graph, index) => {
      const byLevel = new Map();
      for (const node of graph.nodes) {
        const level = Number.isFinite(Number(node.level)) ? Number(node.level) : "none";
        const entries = byLevel.get(level) || [];
        entries.push(node);
        byLevel.set(level, entries);
      }
      return {
        providerId: report.providers[index].providerId,
        levels: [...byLevel.entries()].map(([level, nodes]) => ({
          level,
          nodeCount: nodes.length,
          top: Math.min(...nodes.map((node) => Number(node.y))),
          bottom: Math.max(...nodes.map((node) => Number(node.y) + Number(node.height))),
          center: round((Math.min(...nodes.map((node) => Number(node.y))) +
            Math.max(...nodes.map((node) => Number(node.y) + Number(node.height)))) / 2),
          focusedRootCount: nodes.filter((node) => node.isFocusedRoot === true).length,
          kindCounts: countValues(nodes, (node) => node.kind || "")
        })).sort((left, right) => Number(left.level) - Number(right.level))
      };
    })
  };
}

function branchTopologyReport(report, graphs) {
  return {
    scenario: report.scenario,
    providers: graphs.map((graph, index) => {
      const spacing = summarizeControlledSinkSpacing(graph.nodes, graph.edges);
      const incoming = new Map();
      for (const edge of graph.edges) {
        if (!incoming.has(edge.target)) incoming.set(edge.target, []);
        incoming.get(edge.target).push(edge.source);
      }
      return {
        providerId: report.providers[index].providerId,
        columns: spacing.columns.map((column) => ({
          x: column.x,
          sinkCount: column.sinkCount,
          largeGaps: column.largeGaps.map((gap) => ({
            ...gap,
            afterAncestors: collectAncestorLevels(gap.afterNodeId, incoming, 3),
            beforeAncestors: collectAncestorLevels(gap.beforeNodeId, incoming, 3)
          }))
        }))
      };
    })
  };
}

function collectAncestorLevels(nodeId, incoming, maximumDepth) {
  const result = [];
  let frontier = [nodeId];
  const visited = new Set(frontier);
  for (let depth = 1; depth <= maximumDepth; depth += 1) {
    const next = [...new Set(frontier.flatMap((id) => incoming.get(id) || []))]
      .filter((id) => !visited.has(id))
      .sort(compareIds);
    result.push(next);
    next.forEach((id) => visited.add(id));
    frontier = next;
  }
  return result;
}

function branchMetricsReport(reportValue) {
  return {
    scenario: reportValue.scenario,
    providers: reportValue.providers.map((provider) => ({
      providerId: provider.providerId,
      positionedGraph: provider.positionedGraph,
      placementSelection: provider.placementSelection,
      controlledSinkSpacing: provider.controlledSinkSpacing
    }))
  };
}

function compactReport(reportValue) {
  return {
    scenario: reportValue.scenario,
    providers: reportValue.providers.map((provider) => ({
      providerId: provider.providerId,
      elapsedMs: provider.elapsedMs,
      sourceGraph: provider.sourceGraph,
      positionedGraph: provider.positionedGraph,
      placementSelection: provider.placementSelection,
      routingMetrics: provider.routing.metrics,
      placement: {
        nodeBounds: provider.placement.nodeBounds,
        columnCount: provider.placement.columnCount,
        verticalCenterSpread: provider.placement.verticalCenterSpread,
        meanAbsoluteColumnCenterOffset: provider.placement.meanAbsoluteColumnCenterOffset
      },
      quality: provider.quality,
      controlledSinkSpacing: provider.controlledSinkSpacing
    })),
    placementComparison: reportValue.placementComparison
  };
}

function summarizeWorkspace(provider, workspace, elapsedMs) {
  const graph = workspace.graph;
  const violations = validateLayoutGraph(graph, { checkBounds: true });
  const missingEdges = (graph.edges || []).filter((edge) =>
    edge.routeKind === "unroutable" ||
    edge.routeStatus === "unroutable" ||
    !Array.isArray(edge.points) ||
    edge.points.length < 2
  );
  return {
    providerId: provider.id,
    providerLabel: provider.label,
    elapsedMs: round(elapsedMs),
    sourceGraph: {
      nodes: workspace.sourceGraph.nodes.length,
      edges: workspace.sourceGraph.edges.length,
      nodeKinds: countValues(workspace.sourceGraph.nodes, (node) => node.kind || "unknown"),
      largestNets: largestCounts(workspace.sourceGraph.edges, (edge) => edge.net || "unknown", 12)
    },
    positionedGraph: {
      nodes: graph.nodes.length,
      edges: graph.edges.length,
      width: round(graph.width),
      height: round(graph.height),
      layoutStatus: graph.layoutStatus || null,
      missingEdgeCount: missingEdges.length,
      missingEdgeIds: missingEdges.slice(0, 24).map((edge) => edge.id),
      missingEdgeSamples: missingEdges.slice(0, 8).map((edge) => ({
        id: edge.id,
        physicalNetKey: getNetGroupKey(edge),
        physicalNetEdges: graph.edges
          .filter((candidate) => getNetGroupKey(candidate) === getNetGroupKey(edge))
          .map((candidate) => ({
            id: candidate.id,
            source: candidate.source,
            target: candidate.target,
            routeKind: candidate.routeKind,
            routeStatus: candidate.routeStatus
          })),
        source: summarizeNode(graph.nodes.find((node) => node.id === edge.source)),
        target: summarizeNode(graph.nodes.find((node) => node.id === edge.target)),
        diagnostics: edge.routeDiagnostics || []
      })),
      providerDiagnosticCounts: countCodes(graph.providerDiagnostics || []),
      validationViolationCount: violations.length,
      validationViolationCounts: countCodes(violations),
      validationViolationSamples: violations.slice(0, 24).map((violation) => ({
        ...summarizeViolation(violation),
        edgePoints: graph.edges.find((edge) => edge.id === violation.edgeId)?.points,
        edgeRouteKind: graph.edges.find((edge) => edge.id === violation.edgeId)?.routeKind,
        nodeBox: summarizeNode(graph.nodes.find((node) => node.id === violation.nodeId))
      }))
    },
    placementSelection: graph.layoutMetrics?.placement || null,
    routing: {
      metrics: graph.routingMetrics || null,
      capacity: graph.routingCapacity?.metrics || null,
      channels: summarizeCapacityChannels(graph.routingCapacity?.channels || [])
    },
    placement: summarizePlacement(graph.nodes || []),
    quality: analyzeLayoutQuality(graph),
    controlledSinkSpacing: summarizeControlledSinkSpacing(graph.nodes || [], graph.edges || [])
  };
}

function summarizeNode(node) {
  if (!node) return null;
  return {
    id: node.id,
    kind: node.kind,
    level: node.level,
    x: round(node.x),
    y: round(node.y),
    width: round(node.width),
    height: round(node.height)
  };
}

function summarizeCapacityChannels(channels) {
  return channels.map((channel) => ({
    id: channel.id,
    kind: channel.kind,
    currentSpan: round(channel.currentSpan),
    requiredSpan: round(channel.requiredSpan),
    expansion: round(channel.expansion),
    demandCount: channel.demandKeys?.length || channel.demands?.length || 0,
    laneCount: channel.laneCount || 0,
    placementLaneCount: channel.placementLaneCount ?? null,
    overflowCount: channel.overflowCount || 0,
    placementOverflowCount: channel.placementOverflowCount || 0
  }));
}

function summarizePlacement(nodes) {
  if (nodes.length === 0) return {
    nodeBounds: null,
    columnCount: 0,
    verticalCenterSpread: 0,
    meanAbsoluteColumnCenterOffset: 0,
    columns: []
  };
  const top = Math.min(...nodes.map((node) => node.y));
  const bottom = Math.max(...nodes.map((node) => node.y + node.height));
  const center = (top + bottom) / 2;
  const columnNodes = new Map();
  for (const node of nodes) {
    const key = round(node.x).toFixed(3);
    if (!columnNodes.has(key)) columnNodes.set(key, []);
    columnNodes.get(key).push(node);
  }
  const columns = [...columnNodes.entries()].map(([x, members]) => {
    const columnTop = Math.min(...members.map((node) => node.y));
    const columnBottom = Math.max(...members.map((node) => node.y + node.height));
    const columnCenter = (columnTop + columnBottom) / 2;
    return {
      x: Number(x),
      nodeCount: members.length,
      top: round(columnTop),
      bottom: round(columnBottom),
      height: round(columnBottom - columnTop),
      center: round(columnCenter),
      centerOffset: round(columnCenter - center),
      nodeIdSamples: members.map((node) => node.id).sort(compareIds).slice(0, 8),
      omittedNodeIdCount: Math.max(0, members.length - 8)
    };
  }).sort((left, right) =>
    left.x - right.x || compareIds(left.nodeIdSamples[0], right.nodeIdSamples[0])
  );
  const centers = columns.map((column) => column.center);
  return {
    nodeBounds: { top: round(top), bottom: round(bottom), center: round(center) },
    columnCount: columns.length,
    verticalCenterSpread: round(Math.max(...centers) - Math.min(...centers)),
    meanAbsoluteColumnCenterOffset: round(
      columns.reduce((sum, column) => sum + Math.abs(column.centerOffset), 0) / columns.length
    ),
    columns
  };
}

function compareProviderPlacements(leftGraph, rightGraph) {
  if (!leftGraph || !rightGraph) return null;
  const leftById = new Map(leftGraph.nodes.map((node) => [node.id, node]));
  const rightById = new Map(rightGraph.nodes.map((node) => [node.id, node]));
  const kinds = [...new Set(leftGraph.nodes.map((node) => node.kind || "unknown"))].sort(compareIds);
  return Object.fromEntries(kinds.map((kind) => {
    const ids = leftGraph.nodes
      .filter((node) => (node.kind || "unknown") === kind && rightById.has(node.id))
      .map((node) => node.id);
    const leftOrder = ids.toSorted((leftId, rightId) => compareNodeCenters(
      leftById.get(leftId),
      leftById.get(rightId)
    ));
    const rightOrder = ids.toSorted((leftId, rightId) => compareNodeCenters(
      rightById.get(leftId),
      rightById.get(rightId)
    ));
    const leftRank = new Map(leftOrder.map((id, index) => [id, index]));
    const rightRank = new Map(rightOrder.map((id, index) => [id, index]));
    const rankDifferences = ids.map((id) => Math.abs(leftRank.get(id) - rightRank.get(id)));
    const squaredDifference = ids.reduce((sum, id) => {
      const difference = leftRank.get(id) - rightRank.get(id);
      return sum + difference * difference;
    }, 0);
    const count = ids.length;
    return [kind, {
      nodeCount: count,
      sameRankCount: rankDifferences.filter((difference) => difference === 0).length,
      meanAbsoluteRankDifference: round(
        rankDifferences.reduce((sum, difference) => sum + difference, 0) / Math.max(1, count)
      ),
      maximumRankDifference: Math.max(0, ...rankDifferences),
      spearmanRankCorrelation: count > 1
        ? round(1 - (6 * squaredDifference) / (count * (count * count - 1)))
        : 1
    }];
  }));
}

function compareNodeCenters(left, right) {
  const centerDifference = (left.y + left.height / 2) - (right.y + right.height / 2);
  return centerDifference || compareIds(left.id, right.id);
}

function parseLayoutPolicy(argumentsList) {
  const spacingArgument = argumentsList.find((argument) => argument.startsWith("--cell-spacing="));
  const fanoutXArgument = argumentsList.find((argument) => argument.startsWith("--fanout-x="));
  const recursiveTreeMaximumShiftArgument = argumentsList.find((argument) =>
    argument.startsWith("--recursive-tree-max-shift="));
  const carrierMinimumFanoutArgument = argumentsList.find((argument) =>
    argument.startsWith("--carrier-min-fanout="));
  const features = {
    ...(argumentsList.includes("--balanced-placement") ? { balancedLayerPlacement: true } : {}),
    ...(argumentsList.includes("--minimal-span") ? { minimalSpanLayering: true } : {}),
    ...(argumentsList.includes("--long-edge-dummies") ? { longEdgeDummies: true } : {}),
    ...(argumentsList.includes("--physical-carriers") ? { physicalCarrierRouting: true } : {}),
    ...(argumentsList.includes("--routing-driven-spacing") ? { routingDrivenLayerSpacing: true } : {}),
    ...(argumentsList.includes("--recursive-tree")
      ? { recursiveFocusedTreePlacement: true } : {})
  };
  if (!spacingArgument && !fanoutXArgument && !recursiveTreeMaximumShiftArgument &&
    !carrierMinimumFanoutArgument &&
    Object.keys(features).length === 0) return undefined;
  const spacing = {};
  const layering = {};
  if (spacingArgument) {
    const cellSpacing = Number(spacingArgument.slice("--cell-spacing=".length));
    if (!Number.isFinite(cellSpacing)) throw new Error("--cell-spacing must be a finite number");
    spacing.cellSpacing = cellSpacing;
  }
  if (fanoutXArgument) {
    const fanoutX = Number(fanoutXArgument.slice("--fanout-x=".length));
    if (!Number.isFinite(fanoutX)) throw new Error("--fanout-x must be a finite number");
    spacing.fanoutX = fanoutX;
  }
  if (recursiveTreeMaximumShiftArgument) {
    const maximumShift = Number(
      recursiveTreeMaximumShiftArgument.slice("--recursive-tree-max-shift=".length)
    );
    if (!Number.isFinite(maximumShift)) {
      throw new Error("--recursive-tree-max-shift must be a finite number");
    }
    spacing.recursiveTreeMaximumShift = maximumShift;
  }
  if (carrierMinimumFanoutArgument) {
    const carrierMinimumFanout = Number(
      carrierMinimumFanoutArgument.slice("--carrier-min-fanout=".length)
    );
    if (!Number.isFinite(carrierMinimumFanout)) {
      throw new Error("--carrier-min-fanout must be a finite number");
    }
    layering.carrierMinimumFanout = carrierMinimumFanout;
  }
  return {
    ...(Object.keys(spacing).length > 0 ? { spacing } : {}),
    ...(Object.keys(features).length > 0 ? { features } : {}),
    ...(Object.keys(layering).length > 0 ? { layering } : {})
  };
}

function parseScenario(argumentsList, layoutPolicy) {
  const cell = parseStringArgument(argumentsList, "--focus-cell=");
  const net = parseStringArgument(argumentsList, "--focus-net=");
  if (cell && net) throw new Error("Specify only one of --focus-cell or --focus-net");
  const faninDepth = parseDepthArgument(argumentsList, "--fanin-depth=", cell ? 3 : 1);
  const fanoutDepth = parseDepthArgument(argumentsList, "--fanout-depth=", cell ? 3 : 1);
  if (cell) return {
    focusOptions: { focusedRootNodeIds: [`cell:${cell}`] },
    reportFocus: { focusedRootNodeIds: [`cell:${cell}`] },
    faninDepth,
    fanoutDepth,
    layoutPolicy
  };
  const focusedNet = net || "clk";
  return {
    focusOptions: { focusedRootNetIds: [focusedNet] },
    reportFocus: { focusedRootNetIds: [focusedNet] },
    faninDepth,
    fanoutDepth,
    layoutPolicy
  };
}

function parseStringArgument(argumentsList, prefix) {
  const argument = argumentsList.find((item) => item.startsWith(prefix));
  const value = argument?.slice(prefix.length).trim();
  return value || null;
}

function parseDepthArgument(argumentsList, prefix, fallback) {
  const argument = argumentsList.find((item) => item.startsWith(prefix));
  if (!argument) return fallback;
  const value = Number(argument.slice(prefix.length));
  if (!Number.isInteger(value) || value < 0 || value > 99) {
    throw new Error(`${prefix.slice(0, -1)} must be an integer from 0 to 99`);
  }
  return value;
}

function countCodes(items) {
  const counts = {};
  for (const item of items) {
    const code = item?.code || "unknown";
    counts[code] = (counts[code] || 0) + 1;
  }
  return counts;
}

function countValues(items, selectValue) {
  const counts = {};
  for (const item of items) {
    const value = String(selectValue(item));
    counts[value] = (counts[value] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => compareIds(left, right)));
}

function largestCounts(items, selectValue, limit) {
  return Object.entries(countValues(items, selectValue))
    .map(([value, count]) => ({ value, count }))
    .sort((left, right) => right.count - left.count || compareIds(left.value, right.value))
    .slice(0, limit);
}

function summarizeViolation(violation) {
  return {
    code: violation?.code || "unknown",
    edgeId: violation?.edgeId || null,
    otherEdgeId: violation?.otherEdgeId || null,
    nodeId: violation?.nodeId || null,
    wireRouteId: violation?.wireRouteId || null
  };
}

function compareIds(left, right) {
  return String(left || "").localeCompare(String(right || ""));
}

function round(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000;
}
