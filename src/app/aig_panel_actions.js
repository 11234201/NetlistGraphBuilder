import { copyBrowserText } from "../platform/browser_clipboard.js";
import { revealAigNavigatorSelection } from "../ui/aig_navigator_rows.js";
import { selectAigInspectorTab } from "./aig_panel_state.js";

// The delegated buttons and remote "ui page" share the same list owner.
export function createAigPanelActions({ readWorkspace, readPanels, readFanoutThreshold, readClipboard,
  structureAction, renderPanels, positionList, persist, select, selectedId, setStatus, diagnostics }) {
  let latestCopy = 0;
  async function copySourceText(workspace, text, fieldIndex, kind) {
    const ticket = ++latestCopy;
    const field = fieldIndex !== undefined;
    const objectId = selectedId();
    const current = () => ticket === latestCopy && readWorkspace() === workspace && (!(field || kind) || selectedId() === objectId);
    try {
      await copyBrowserText(text, readClipboard());
    } catch (error) {
      if (!current()) return;
      const message = field ? "Copy unavailable. Select the original field value to copy it manually."
        : kind === "normalized" ? "Copy unavailable. Select the Object ID to copy it manually."
        : "Copy unavailable. Select the name or source ID to copy it manually.";
      setStatus(message);
      const operation = field ? "aig.ci.copy" : "aig.source.copy";
      diagnostics.emit("warning", "export", message, { ...diagnostics.context(), operation, code: operation + ".failed",
        ...(field && { objectId, fieldIndex: Number(fieldIndex) }), ...(kind && { objectId, copyKind: kind }), recovery: "manual-copy", error });
      return;
    }
    if (current()) setStatus(field ? "Original CI field value copied." : kind === "normalized" ? "Normalized ID copied."
      : kind === "definition" ? "Definition name copied." : "Full name or source ID copied.");
  }

  return function panelEvent(data) {
    const workspace = readWorkspace();
    if (!workspace) return;
    const panels = readPanels();
    if (data.aigAnalysisSelect) panels.navigator.tab = "analysis";
    if (structureAction(data)) return;
    if (data.aigSelect) return select(data.aigSelect);
    if (data.aigCopy !== undefined) return copySourceText(workspace, data.aigCopy, data.aigCiField, data.aigCopyKind);
    if (data.aigNavTab) {
      if (panels.navigator.tab !== data.aigNavTab) panels.navigator.page = 0;
      panels.navigator.tab = data.aigNavTab;
    }
    else if (data.aigInspectorTab) panels.inspector = selectAigInspectorTab(panels.inspector, data.aigInspectorTab);
    else if (data.aigCiToggle !== undefined) panels.inspector.ciExpanded = !panels.inspector.ciExpanded;
    else if (data.aigPage !== undefined) {
      const target = data.aigPageTarget;
      if (target !== "inspector" && target !== "navigator") return;
      panels[target].page = Number(data.aigPage);
      if (target === "inspector" && panels.inspector.tab === "analysis") panels.inspector.ciExpanded = true;
    } else if (data.aigShowSelection) {
      panels.navigator = revealAigNavigatorSelection(workspace.presentation, panels.navigator, data.aigShowSelection, readFanoutThreshold());
    } else return;
    renderPanels();
    if (data.aigShowSelection) positionList?.("objects", { focus: true });
    persist();
  };
}
