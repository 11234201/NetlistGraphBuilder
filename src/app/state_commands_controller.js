import { getViewportHost } from "../ui/viewport_host.js";
import { cloneGraphOverrides } from "../domains/netlist/graph_overrides.js";
import { normalizeLayoutPolicy } from "../layout/layoutPolicy.js";
import { normalizeSingleViewMode } from "./singleViewMode.js";
import { focusedNetName } from "./focusedSelection.js";
import { createViewportProjection } from "../foundation/viewport.js";
import { createViewportFrame, createViewportFrameUpdate } from "../foundation/viewport_frame.js";
import { getViewportDetailLevel } from "../foundation/viewport_detail.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createStateCommandsController({ state, elements, services }) {
  function applyTransform(shouldPersist = true) {
    const host = getViewportHost(elements.mount);
    if (!host?.getPresentationElement?.()) {
      return;
    }
    let frame = services.singleViewSession.readState().viewportFrame;
    if (!frame) {
      const bounds = host.getContentBounds(), rect = host.getViewportRect();
      if (bounds && rect?.width > 0 && rect?.height > 0) frame = createViewportFrame(bounds, rect);
    }
    const scale = frame ? createViewportProjection(frame.viewportSize, frame.viewBox, state.transform).scale : state.transform.scale;
    host.setTransform(state.transform);
    const detail = getViewportDetailLevel(scale);
    elements.mount.classList.toggle("is-low-detail", detail !== "full");
    elements.mount.classList.toggle("is-overview", detail === "overview");
    if (shouldPersist) services.persistSession();
  }

  function setSingleTransform(transform, { fitCurrent = false, fitNext = false } = {}) {
    const host = fitCurrent && getViewportHost(elements.mount);
    const bounds = host && host.getContentBounds(), rect = host && host.getViewportRect();
    const frameUpdate = createViewportFrameUpdate({ fitCurrent, fitNext }, bounds, rect);
    if (!state.document?.documentId || !state.currentModule?.name) {
      return services.singleViewSession.importState({ viewport: transform, ...frameUpdate }).viewport;
    }
    return services.singleViewSession.dispatch({
      type: "viewport.set",
      viewport: transform,
      ...frameUpdate
    }).session.viewport;
  }

  function setSingleLayoutPolicy(layoutPolicy) {
    const normalized = normalizeLayoutPolicy(layoutPolicy);
    if (!state.document?.documentId || !state.currentModule?.name) {
      return services.singleViewSession.importState({ layoutPolicy: normalized }).layoutPolicy;
    }
    services.singleViewSession.dispatch({ type: "layout.policy.set", layoutPolicy: normalized });
    return state.layoutPolicy;
  }

  function setSingleViewMode(viewMode) {
    const normalized = normalizeSingleViewMode(viewMode);
    if (!state.document?.documentId || !state.currentModule?.name) {
      services.singleViewSession.importQuery({ viewMode: normalized });
      services.recordViewHistory();
      return { rejected: null };
    }
    const result = services.singleViewSession.dispatch({ type: "view.mode.set", viewMode: normalized });
    services.recordViewHistory();
    return result;
  }

  function setSingleFocusedDepths(faninDepth, fanoutDepth) {
    if (!state.document?.documentId || !state.currentModule?.name) {
      services.singleViewSession.importQuery({ faninDepth, fanoutDepth });
      services.recordViewHistory();
      return null;
    }
    const result = services.singleViewSession.dispatch({ type: "view.depths.set", faninDepth, fanoutDepth });
    services.recordViewHistory();
    return result;
  }

  function replaceSingleFocusedRoots(nodeIds, activeNodeId = null) {
    if (!state.document?.documentId || !state.currentModule?.name) {
      services.recordViewHistory();
      return null;
    }
    const roots = (nodeIds || []).map((nodeId) => {
      const netName = focusedNetName(nodeId);
      if (netName) return { nodeId, objectRef: services.singleViewSession.objectRefForNet(netName) };
      const node = state.fullGraph?.nodes.find((item) => item.id === nodeId);
      return node ? { nodeId, objectRef: services.singleViewSession.objectRefForNode(node) } : null;
    }).filter((item) => item?.objectRef);
    const activeObjectRef = roots.find((item) => item.nodeId === activeNodeId)?.objectRef
      || roots[0]?.objectRef
      || null;
    const result = services.singleViewSession.dispatch({
      type: "focus.replace",
      objectRefs: roots.map((item) => item.objectRef),
      activeObjectRef
    });
    services.recordViewHistory();
    return result;
  }

  function setSingleOverrides(overrides) {
    if (!state.document?.documentId || !state.currentModule?.name) {
      services.singleViewSession.importState({ overrides: overrides || null });
      services.recordViewHistory();
      return;
    }
    services.singleViewSession.dispatch({ type: "overrides.set", overrides });
    services.recordViewHistory();
  }

  function editOverrides(current, update, publish) {
    const overrides = {
      nodePositions: new Map(current?.nodePositions || []),
      nodeSizes: new Map(current?.nodeSizes || []),
      graphOverrides: cloneGraphOverrides(current?.graphOverrides)
    };
    // Inspector edits require a fresh layout. Keep the new overrides private
    // until its candidate is installed, just like positioned drag updates.
    if (typeof update === "function") {
      update(overrides);
      return publish(overrides);
    }
    update.edit(overrides);
    return update.stage(overrides, () => publish(overrides));
  }

  function updateSingleOverrides(update) {
    return editOverrides(services.singleViewSession.readState().overrides, update, setSingleOverrides);
  }

  function setCompareOverrides(side, overrides) {
    services.compareViewSessions.dispatch(side, { type: "overrides.set", overrides });
    // A Compare-side move/resize is one user operation; capture both side state
    // and the owning side override after the command has committed.
    services.recordViewHistory({
      label: "Layout override",
      affectedSessionIds: [`compare:${side}`]
    });
  }

  function updateCompareOverrides(side, update) {
    return editOverrides(services.compareViewSessions.readState(side).overrides, update,
      overrides => setCompareOverrides(side, overrides));
  }

  return Object.freeze({ applyTransform, setSingleTransform, setSingleLayoutPolicy, setSingleViewMode, setSingleFocusedDepths, replaceSingleFocusedRoots, setSingleOverrides, updateSingleOverrides, setCompareOverrides, updateCompareOverrides });
}

export const stateCommandsPorts = Object.freeze({
  state: [
    "activeFocusedRootNodeId", "compare", "coneRootNodeId", "currentModule", "document",
    "faninDepth", "fanoutDepth", "focusedRootNodeIds", "fullGraph", "graphOverrides",
    "layoutPolicy", "nodePositions", "nodeSizes", "transform", "viewMode"
  ],
  elements: [
    "canvas", "mount"
  ],
  services: [
    "compareViewSessions", "persistSession", "recordViewHistory", "singleViewSession"
  ]
});
