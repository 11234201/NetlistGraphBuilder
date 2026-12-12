import { exportProcessLog } from "../application/log_export.js";
import { createUiPreferencesStore } from "./ui_preferences.js";
import { createWorkbenchViewportBridge } from "./workbench_viewport_bridge.js";
import { createWorkbenchShell } from "../ui/workbench_shell_controller.js";
import { createInspectorTabsController } from "../ui/inspector_tabs_controller.js";
import { createWorkbenchContextController } from "../ui/workbench_context_controller.js";
import { createActivityIndicatorController } from "../ui/activity_indicator_controller.js";
import { createProcessLogController } from "../ui/process_log_controller.js";
import { createProcessLogElements } from "../ui/workbench_elements.js";

export function createWorkbenchProcessLog({ activity, elements, windowTarget, setStatus, browserDownload }) {
  return createProcessLogController({
    elements: createProcessLogElements(elements), windowTarget, setStatus,
    exportLog: activity && (options => exportProcessLog(activity, options)),
    copyText: text => windowTarget.navigator.clipboard.writeText(text),
    downloadText: (text, fileName, type) => browserDownload.text(text, fileName, type)
  });
}

export function createWorkbenchUi({
  document, windowTarget, activity, readViews, readContext, subscribe, singleViewSession,
  compareViewSessions, applyTransform, applyCompareTransforms, closeLog, logProcess, domainViewport, readCommittedViewportFrame
}) {
  const viewport = createWorkbenchViewportBridge({
    readViews, singleViewSession, compareViewSessions, applyTransform, applyCompareTransforms, windowTarget,
    commitView: domainViewport?.commit, previewView: domainViewport?.preview, readCommittedViewportFrame, readContext, logProcess
  });
  const preferences = createUiPreferencesStore({ windowTarget, onError: (error) =>
    logProcess("warning", "persistence", "UI preferences unavailable; using this window only", { error }) });
  const shell = createWorkbenchShell({ document, windowTarget, preferences, onViewportResize: viewport.onViewportResize });
  const inspector = createInspectorTabsController({
    container: document.querySelector("#selectionDetails"),
    sectionContent: { analysis: document.querySelector("#netlistAnalysisDetail") },
    summaryButton: document.querySelector("#selectionSummaryButton"),
    copyText: (text) => windowTarget.navigator.clipboard.writeText(text),
    onCopyError: (details) => logProcess("warning", "export", "Inspector name copy failed", details),
    initialTab: shell.getPreferences().inspectorTab,
    onTabChange: shell.setInspectorTab
  });
  const analysis = document.querySelector("#netlistAnalysis");
  const showResult = () => {
    inspector.selectTab("analysis");
    if (document.querySelector("#inspectorPanel").hidden) shell.setPanelOpen("inspector", true);
  };
  analysis?.addEventListener("recon-result-selected", showResult);
  const context = createWorkbenchContextController({ document, windowTarget, readContext, closeLog });
  const indicator = createActivityIndicatorController({ activity, document, windowTarget });
  const unsubscribe = subscribe(context.scheduleRefresh);
  return Object.freeze({
    shell,
    refresh: context.scheduleRefresh,
    refreshViewport: viewport.refresh,
    dispose() {
      analysis?.removeEventListener("recon-result-selected", showResult);
      unsubscribe(); indicator.dispose(); context.dispose(); inspector.dispose(); shell.dispose(); viewport.dispose();
    }
  });
}
