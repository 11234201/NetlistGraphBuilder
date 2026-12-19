import { chooseOccurrence } from "../ui/occurrence_choice_panel.js";
import { createPinHierarchyNavigation } from "./pin_hierarchy_navigation.js";
import { confirmPinHierarchyWorkspace, selectPinHierarchyTarget } from "./pin_hierarchy_workspace.js";
import { fitViewport } from "./view_query_candidate.js";

export function attachPinHierarchyNavigation({ readContext, readDestination, readDocumentElement, services, actions }) {
  function openTarget(target, side, isCurrent, label, captureJob) {
    const { module, workspace, documentId } = readDestination(target.moduleName, side);
    if (!module) throw Object.assign(new Error("Hierarchy module is no longer available"), {
      code: "hierarchy.module-unavailable"
    });
    if (target.kind === "module" && !side) {
      // Retain Single's saved module workspace. Its render boundary owns any
      // failure and publishes the status only after a successful installation.
      return actions.selectModule(module.name, { ...target, readyMessage: `Opened submodule ${module.displayName}` });
    }
    return actions.runViewHistoryTransaction({
      label: label || (target.kind === "module" ? "Open child module" : target.instance ? "Step out to parent pin" : "Step into module pin"),
      affectedSessionIds: [side ? `compare:${side}` : "single:primary"]
    }, () => new Promise((resolve, reject) => {
      const complete = graph => {
        if (target.kind === "module") {
          actions.setCompareTransform(side, { x: 0, y: 0, scale: 1 }, false, { fitCurrent: true });
          actions.applyCompareTransforms();
          actions.clearCompareSelection(side);
          resolve(true);
          return;
        }
        const { node, objectRef } = selectPinHierarchyTarget(graph, target, documentId);
        if (side) {
          const kind = target.kind === "net" ? "net" : target.objectKind || (target.instance ? "cell" : "port");
          actions.selectCompareObject(kind, objectRef.localId, true, side, false,
            { objectRef: { ...objectRef, kind }, localOnly: true });
        } else {
          actions.setSelectedNode(node.id, false, { objectRef });
          const port = node.ports?.find(item => item.pin === target.terminalId || item.rawPin === target.pinName);
          actions.centerGraphPoint(port ? { x: node.x + port.x, y: node.y + port.y } :
            { x: node.x + node.width / 2, y: node.y + node.height / 2 }, node.width);
        }
        actions.commitViewHistory();
        resolve(true);
      };
      const callbacks = { onFailed: reject, onCancelled: () => resolve(false) };
      if (side) {
        actions.renderCompareGraphs({ ...callbacks, onCommitted: graphs => complete(graphs[side]),
          navigationCandidate: { side, target, module, isCurrent, captureJob, commit: apply => apply() } });
        return;
      }
      actions.renderCurrentModuleGraph({
        ...callbacks, onRendered: complete,
        prepareWorkspace: value => confirmPinHierarchyWorkspace(value, target),
        navigationCandidate: {
          isCurrent, viewportData: fitViewport,
          prepareInput(previous) {
            return { ...previous, ...workspace, module,
              occurrenceRootModuleName: target.rootModuleName, occurrencePath: target.occurrencePath,
              pinNavigation: { target, threshold: services.SEARCH_FIRST_NODE_THRESHOLD },
              artifactIdentity: { ...previous.artifactIdentity, unitId: target.moduleName }
            };
          },
          commit({ navigationQuery }) {
            actions.selectModule(target.moduleName, { ...target, deferRender: true, historyMode: "restore" });
            services.singleViewSession.importNavigation(navigationQuery);
          }
        }
      });
    }));
  }
  const navigatePin = createPinHierarchyNavigation({
    readContext, openTarget,
    chooseOccurrence: (occurrences, moduleName, truncated) =>
      chooseOccurrence(readDocumentElement().ownerDocument, occurrences, moduleName, truncated),
    setStatus: (...args) => services.setStatus(...args),
    logProcess: (...args) => services.logProcess(...args)
  });
  return { navigatePin, openTarget };
}
