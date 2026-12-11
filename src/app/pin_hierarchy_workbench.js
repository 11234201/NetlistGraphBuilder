import { chooseOccurrence } from "../ui/occurrence_choice_panel.js";
import { createPinHierarchyNavigation } from "./pin_hierarchy_navigation.js";
import { confirmPinHierarchyWorkspace, preparePinHierarchyWorkspaceInput, selectPinHierarchyTarget } from "./pin_hierarchy_workspace.js";

export function attachPinHierarchyNavigation({ readContext, readDestination, readDocumentElement, services, actions }) {
  function openTarget(target, side, isCurrent, label) {
    const { module, workspace, documentId } = readDestination(target.moduleName, side);
    if (!module) return;
    return actions.runViewHistoryTransaction({
      label: label || (target.instance ? "Step out to parent pin" : "Step into module pin"),
      affectedSessionIds: [side ? `compare:${side}` : "single:primary"]
    }, () => new Promise((resolve, reject) => {
      const complete = graph => {
        const { node, objectRef } = selectPinHierarchyTarget(graph, target, documentId);
        if (side) {
          const kind = target.objectKind || (target.instance ? "cell" : "port");
          actions.selectCompareObject(kind, objectRef.localId, true, side, false,
            { objectRef: { ...objectRef, kind }, localOnly: true });
        } else {
          actions.setSelectedNode(node.id, false, { objectRef });
          const port = node.ports?.find(item => item.pin === target.terminalId || item.rawPin === target.pinName);
          actions.centerGraphPoint(port ? { x: node.x + port.x, y: node.y + port.y } :
            { x: node.x + node.width / 2, y: node.y + node.height / 2 }, node.width);
        }
        actions.commitViewHistory();
        resolve();
      };
      const callbacks = { onFailed: reject, onCancelled: resolve };
      if (side) {
        actions.renderCompareGraphs({ ...callbacks, onCommitted: graphs => complete(graphs[side]),
          navigationCandidate: { side, target, module, isCurrent, commit: apply => apply() } });
        return;
      }
      let input;
      actions.renderCurrentModuleGraph({
        ...callbacks, onRendered: complete,
        prepareWorkspace: value => confirmPinHierarchyWorkspace(value, target),
        navigationCandidate: {
          isCurrent,
          prepareInput(previous, buildFullGraph) {
            input = preparePinHierarchyWorkspaceInput({ ...previous, ...workspace, module,
              occurrenceRootModuleName: target.rootModuleName, occurrencePath: target.occurrencePath,
              artifactIdentity: { ...previous.artifactIdentity, unitId: target.moduleName }
            }, target, services.SEARCH_FIRST_NODE_THRESHOLD, buildFullGraph);
            return input;
          },
          commit() {
            actions.selectModule(target.moduleName, { ...target, deferRender: true, historyMode: "restore" });
            services.singleViewSession.importNavigation({ showPath: null, viewMode: input.viewMode,
              focusedRootNodeIds: input.focusedRootNodeIds, activeFocusedRootNodeId: input.activeFocusedRootNodeId,
              ...(input.viewMode === "focused" ? { faninDepth: 1, fanoutDepth: 1 } : {}) });
          }
        }
      });
    }));
  }
  const navigatePin = createPinHierarchyNavigation({
    readContext, openTarget,
    chooseOccurrence: (occurrences, moduleName) =>
      chooseOccurrence(readDocumentElement().ownerDocument, occurrences, moduleName),
    setStatus: (...args) => services.setStatus(...args),
    logProcess: (...args) => services.logProcess(...args)
  });
  return { navigatePin, openTarget };
}
