import { aigPathIndex, prepareAigPathIndex } from "./show_path.js";
import { defineDomainFeature } from "../../contracts/domain_feature.js";
import { aigGeometryOwner, importAigDocument, readAigSearchIndex, restoreImportedAigView, validateAigSource } from "./parse_runtime.js";
import { queryAigView, restoreAigFocus } from "./aig_view_query.js";
import { searchAigIndex, createAigQuery } from "./aig_query.js";
import { projectAigLayout, AIG_DISPLAY_VERSION, AIG_FONT } from "./aig_projection.js";
import { restoreAigFanout } from "./aig_fanout_routes.js";
import { createAigScene } from "./aig_scene.js";
import { normalizeAigPresentation, aigNodeStyle, aigEdgeStyle, changedFanoutNodes } from "./aig_presentation.js";
import { graphvizJsonToGeometry } from "../../layout/graphviz_geometry.js";
import { describeAigSelection, AIG_NEIGHBOR_COLORS } from "./selection_highlights.js";
import { createAigStructureRuntime } from "./structure_runtime.js";
import { createStructureQuery } from "./structure_query.js";
import { createStructurePresentation } from "./structure_presentation.js";
import { summarizeStructureWork } from "../../analysis/structure_diagnostics.js";
import { immutableSnapshot, isImmutableSnapshot } from "../../foundation/immutable_snapshot.js";

const cache = new Map();
const cacheIds = new WeakMap();
let nextCacheId = 0;
const MAX_CACHE_ENTRIES = 4;
const MAX_CACHE_NODES = 20000;
let cacheNodes = 0;

// Map/Set snapshots have a cost even if their entries are already immutable.
// Snapshot document indexes once per imported revision, never per viewport.
const documentIndexes = new WeakMap();
function protectedIndexes(document) {
  const cached = documentIndexes.get(document);
  if (cached) return cached;
  const value = immutableSnapshot({
    query: createAigQuery(document.model.model, document.model.analysis),
    index: readAigSearchIndex(document)
  }, { allowFunctions: true });
  if (isImmutableSnapshot(document.model)) documentIndexes.set(document, value);
  return value;
}

export const aigFeature = defineDomainFeature({
  id: "aig",
  resourceUsage: () => ({cacheEntries:cache.size, cacheNodes, maxEntries:MAX_CACHE_ENTRIES, maxNodes:MAX_CACHE_NODES}),
  inputFormats: [{ id: "abc-dot", extensions: [".dot"] }, { id: "blif", extensions: [".blif"] }],
  capabilities: { focused: true, compare: false, timing: false, cellConfig: false, adjust: false,
    geometry: "curves", exportSvg: true, whole: true },
  panels: [{ id: "aig-navigator" }, { id: "aig-inspector" }],
  layoutProfiles: [{ id: "graphviz", label: "Graphviz", geometry: "curves" }],
  importSource: importAigDocument,
  validateSource: validateAigSource,
  listUnits: (document) => [{ id: "whole", label: document.model.name }],
  buildSearchIndex: readAigSearchIndex,
  search: searchAigIndex,
  queryView: queryAigView,
  pathIndex: aigPathIndex,
  restoreFocus: restoreAigFocus,
  restoreView: restoreImportedAigView,
  projectDiagram: projectAigDiagram,
  normalizePresentation: normalizeAigPresentation,
  createWorkspaceStages({ layout, reportScope, execute }) {
    return {
      query({ document, session, signal }) {
        const pending = session?.showPath?.enabled && prepareAigPathIndex(document.model.model, execute, signal);
        function query() {
          signal?.throwIfAborted();
          const view = queryAigView(document, session);
          const real = view.analysisModel || view.model;
          reportScope?.({ viewScopeId: view.analysisScopeLabel || "whole", visibleNodes: real.nodes.length, visibleEdges: real.edges.length });
          return view;
        }
        return pending ? pending.then(query) : query();
      },
      project: projectAigDiagram,
      measure: (diagram) => diagram,
      async layout(diagram, { document, signal }) {
        if (signal?.aborted) throw Object.assign(new Error("AIG layout cancelled"), { name: "AbortError" });
        if (diagram.dot === null) return { kind: "curve-geometry.v1", bounds: { width: 1, height: 1 }, nodes: [], edges: [] };
        // New sessions and CI metadata revisions can share geometry only
        // within this source and for exactly the same complete projection.
        const owner = aigGeometryOwner(document);
        if (!cacheIds.has(owner)) cacheIds.set(owner, ++nextCacheId);
        const key = JSON.stringify([cacheIds.get(owner), document.model.model.normalizationVersion,
          AIG_DISPLAY_VERSION, AIG_FONT, layout.version, diagram.style, diagram.scope, diagram.dot,
          [...diagram.nodeLabels], diagram.levels]);
        if (cache.has(key)) {
          const value = cache.get(key); cache.delete(key); cache.set(key, value); return value;
        }
        const json = await layout.render(diagram.dot, { signal });
        const value = graphvizJsonToGeometry(restoreAigFanout(json, diagram.fanout), { nodeLabels: diagram.nodeLabels });
        if (signal?.aborted) throw Object.assign(new Error("AIG layout cancelled"), { name: "AbortError" });
        if (!cache.has(key) && value.nodes.length <= MAX_CACHE_NODES) {
          while (cache.size && (cache.size >= MAX_CACHE_ENTRIES || cacheNodes + value.nodes.length > MAX_CACHE_NODES)) {
            const oldest = cache.keys().next().value; cacheNodes -= cache.get(oldest).nodes.length; cache.delete(oldest);
          }
          cache.set(key, value); cacheNodes += value.nodes.length;
        }
        return value;
      },
      applyOverrides: (geometry) => geometry,
      createScene: (geometry, { presentationPolicy }, view) => createAigScene(view.model, view.analysis, geometry, presentationPolicy)
    };
  },
  describeWorkspace(document, pipeline) {
    const { index, query } = protectedIndexes(document);
    const view = pipeline.queryResult;
    const displayQuery = view === document.model ? query : createAigQuery(view.model, view.analysis);
    return { searchFirst: Boolean(view.searchFirst), path: view.path || null, outsideRoots: view.outsideRoots || [], geometry: pipeline.graph, scene: pipeline.scene, query, displayQuery, searchIndex: index,
      displayModel: view.model, displayAnalysis: view.analysis, analysisModel: view.analysisModel || view.model,
      analysisScopeId: view.analysisScopeId || "whole", analysisScopeLabel: view.analysisScopeLabel || "whole",
      visibleNodeIds: view.visibleNodeIds, visibleEdgeIds: view.visibleEdgeIds,
      truncated: view.truncated, hiddenEndpointCount: view.hiddenEndpointCount,
      search: (text, limit) => searchAigIndex(index, text, limit) };
  },
  analysisActivity: Object.freeze({
    title: "AIG structure",
    stages: Object.freeze({ blocks: "Finding blocks", reconvergence: "Checking reconvergence" }),
    partialSummary: result => summarizeStructureWork(result, result.reconvergence, result.blocks)
  }),
  createAnalysisService: (document, workspace) => createAigStructureRuntime(workspace?.analysisModel || document.model.model),
  queryAnalysis: createStructureQuery,
  analysisPresentation: (workspace, view, policy) => createStructurePresentation(workspace.geometry, view, policy),
  scene: (workspace, policy, selectedId, structure) => createAigScene(workspace.displayModel || workspace.document.model.model,
    workspace.displayAnalysis || workspace.document.model.analysis, workspace.geometry, policy, selectedId, structure),
  nodeStyle: (workspace, node, policy) => aigNodeStyle(node, workspace.displayAnalysis, workspace.displayQuery, policy),
  changedFanoutNodes,
  edgeStyle: (workspace, edge, policy) => aigEdgeStyle(edge, workspace.displayQuery, policy),
  selectionHighlights: (workspace, selectedId, policy) => describeAigSelection(workspace.displayQuery, selectedId, policy),
  selectionHighlightColors: AIG_NEIGHBOR_COLORS
});

function projectAigDiagram(imported, { presentationPolicy } = {}) {
  if (!imported.model.nodes.length) return { dot: null };
  return { ...projectAigLayout(imported.model, presentationPolicy),
    style: normalizeAigPresentation(presentationPolicy).viewStyle, scope: imported.analysisScopeLabel || "whole",
    levels: imported.model.nodes.map(node => node.level),
    nodeLabels: new Map(imported.model.nodes.map((node) => [node.id, node.label])) };
}
