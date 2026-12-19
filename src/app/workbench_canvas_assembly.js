import { readWorkbenchViewportData } from "./workbench_view_context.js";
import { paintSchematicSelection } from "../ui/schematic_selection_controller.js";
import { findGraphNetEdges, findGraphNodeById, findGraphNodesByName, findGraphPinSelection } from "../domains/netlist/graph_object_refs.js";
import { withSchematicExportHighlights } from "../ui/schematic_export_highlights.js";
import { compareTerminalCenteringScope } from "./compare_terminal_centering.js";
import { createNetRoutingBridge } from "./net_routing_bridge.js";
import { createCompareWorkspaceIdentity } from "./workspace_identity.js";
import { retainedSingleNodeSelection } from "./selection_restore.js";
import { createWorkspacePresentation } from "./workspace_presentation.js";
import { createRendererPreference } from "./renderer_preference.js";
import { createCanvasViewportHost } from "../render/canvas/canvas_viewport_host.js";
import { scheduleAdjustedCommit } from "./adjusted_canvas.js";
import { createWorkspaceViewportCommit } from "./workspace_viewport_commit.js";

export function createCanvasAssembly({ state, services, actions, getElements, activity, readSource,
  debugEditing, compute, readNavigation, readSnapshots }) {
  const mountFor = side => {
    const elements = getElements();
    return side === "left" ? elements.leftMount : side === "right" ? elements.rightMount : elements.mount;
  };
  const sideOf = target => target === mountFor("left") ? "left" : target === mountFor("right") ? "right" : null;
  function readViewportData(target) {
    const side = sideOf(target);
    return readWorkbenchViewportData({ side, compareActive: state.compare.active,
      documentId: readSource(side).document?.documentId, documentRevision: readSource(side).document?.sourceRevision,
      unitId: side ? state.compare[`${side}ModuleName`] : state.currentModule?.name
    }, () => side ? services.compareViewSessions.readState(side) : services.singleViewSession.readState());
  }
  function scheduleAdjustedDrag({ target, graph, nodeId, isCurrent, commit, preview }) {
    const request = services.renderGeneration.current();
    const canEdit = debugEditing.capture(() => state.calibrationMode);
    const context = { ...readViewportData(target).context, moduleName: graph.moduleName, nodeId,
      provider: graph.layoutProvider, requestId: request.id, outcome: "retained-workspace" };
    scheduleAdjustedCommit({ activity, request, context, editSignal: debugEditing.signal, preview, commit,
      isCurrent: () => canEdit() && isCurrent(), afterPaint: actions.runAfterNextPaint,
      logProcess: services.logProcess, setStatus: services.setStatus });
  }
  const refreshMountedBackend = target => {
    onWorkspaceMounted(target);
    if (state.compare.active) {
      actions.applyCompareHighlights();
      actions.applyCompareTransforms();
    } else actions.applyTransform();
  };
  const presentation = createWorkspacePresentation({
    createCanvasHost: createCanvasViewportHost,
    readPreference: () => rendererPreference.read(),
    logProcess: (...args) => services.logProcess(...args),
    readViewportData,
    commitViewportData: createWorkspaceViewportCommit({ readSingleViewSession: () => services.singleViewSession,
      readCompareViewSessions: () => services.compareViewSessions, sideOf }),
    onBackendReplacement: refreshMountedBackend
  });
  actions.readCommittedViewportFrame = presentation.readCommittedViewportFrame;
  const rendererPreference = createRendererPreference({
    activity, logProcess: (...args) => services.logProcess(...args),
    readContext: () => ({ documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision,
      view: state.compare.active ? "compare" : "single" }),
    readUrl: () => getElements().rendererSelect?.ownerDocument.location.search || "",
    readControl: () => getElements().rendererSelect,
    needsBackend: presentation.needsBackend,
    readViews() {
      const request = services.renderGeneration.current();
      return (state.compare.active ? ["left", "right"] : [null]).flatMap(side => {
        const target = mountFor(side);
        const graph = side ? state.compare.graphs[side] : state.graph;
        const scene = side ? state.compare.scenes[side] : state.scene;
        if (!scene || !presentation.isMounted(target, graph)) return [];
        return [{ side, target, workspace: { graph, scene }, isCurrent: request.isCurrent, renderSignal: request.signal }];
      });
    },
    stage: (views, isCurrent, options) => presentation.stage(views, isCurrent, options.onError, options),
    refresh: refreshMountedBackend,
    setStatus: (...args) => services.setStatus(...args)
  });
  actions.setRendererPreference = async preference => {
    const selected = await rendererPreference.set(preference);
    return state.compare.active
      ? { preference: selected, backends: { A: presentation.backend(mountFor("left")), B: presentation.backend(mountFor("right")) } }
      : { preference: selected, backend: presentation.backend(mountFor(null)) };
  };
  const netRouting = createNetRoutingBridge({
    readContext: (side) => ({
      fullGraph: side ? state.compare.fullGraphs[side] : state.fullGraph,
      sideOverrides: state.compare.graphOverrides,
      graphOverrides: side ? state.compare.graphOverrides[side] : state.graphOverrides
    }),
    updateOverrides: (side, update) => side
      ? actions.updateCompareOverrides(side, update) : actions.updateSingleOverrides(update),
    rebuild: (side, options) => side ? actions.renderCompareGraphs(options) : actions.renderCurrentModuleGraph({
      ...options,
      onRendered: () => state.selectedNet
        ? actions.setSelectedNet(state.selectedNet, false)
        : actions.setSelectedNode(state.selectedNodeId, false, retainedSingleNodeSelection(
          services.singleViewSession, state.fullGraph, state.graph, state.selectedNodeId))
    })
  });
  function onWorkspaceMounted(mount) {
    if (mount === getElements().mount && !state.compare.active) {
      const selected = services.singleViewSession?.readState().selectedObjectRef;
      const displayedNode = findGraphNodeById(state.graph, state.selectedNodeId);
      paintSchematicSelection(mount, displayedNode?.id || state.selectedNodeId, state.selectedNet,
        { edgeIds: state.selectedNet ? findGraphNetEdges(state.graph, state.selectedNet).map(edge => edge.id) : [],
          ...findGraphPinSelection(state.graph, displayedNode?.id, selected?.terminalId),
          ...(selected && selected.kind !== "net" ? {
            nodeIds: findGraphNodesByName(state.graph, selected.kind, selected.localId, selected.occurrencePath).map(node => node.id)
          } : {}) });
      if (!selected || (selected.kind === "wiring" && !findGraphNodeById(state.fullGraph, state.selectedNodeId))) {
        actions.renderSelection(displayedNode);
      }
    }
    readNavigation().refresh(mount);
  }

  const capabilities = {
    "presentation": { syncTiming: () => services.timingDisplayController.sync() },
    "compare-canvas": { scheduleAdjustedDrag, compute, activity, isCompareActive: () => state.compare.active,
      changeFocusedRoots: (...args) => actions.changeFocusedRoots(...args),
      readTerminalCenteringScope: () => compareTerminalCenteringScope(state.compare) },
    "workspace-render": { activity, compute, mounted: onWorkspaceMounted, presentation },
    "compare-workspace": { activity, compute, presentation, readCompareSource: readSource,
      analyzeCompare: (...args) => readSnapshots().analyzeCurrent(...args),
      onCompareCommitted: () => readSnapshots().refresh(), onExit: () => readSnapshots().close(),
      readWorkspaceIdentity: providerId => createCompareWorkspaceIdentity(state, services.readCellLibrary?.(), providerId) },
  };
  function controllerPorts({ navigatePin, validateSavedPath, exportScene }) {
    return { ...capabilities,
      "canvas": { navigatePin, scheduleAdjustedDrag, compute, activity },
      "golden": { validateSavedPath, readCompareSource: readSource,
        isNetlistActive: () => !getElements().canvas?.ownerDocument?.body?.classList?.contains("has-domain-workspace"),
        exportScene(scene, side) {
          const elements = getElements();
          const marked = withSchematicExportHighlights(scene, side === "left" ? elements.leftMount : side === "right" ? elements.rightMount : elements.mount);
          return exportScene(marked, side);
        } },
    };
  }
  return { mountFor, presentation, netRouting, onWorkspaceMounted, rendererPreference, controllerPorts };
}
