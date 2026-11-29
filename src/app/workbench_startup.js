import { restoreWorkbenchStorage } from "./workbench_storage.js";
import { createBrowserElkFactory } from "../platform/elk_runtime.js";
import { getLayoutProvider } from "../layout/layoutProvider.js";
import { ELK_LAYOUT_PROVIDER_ID } from "../layout/elkLayoutProvider.js";

// Compose stored preferences and the active document's startup in one place.
export function initializeWorkbench({ windowTarget, logProcess, setCellConfig, getSessionSnapshot,
  applySessionPreferences, renderLayoutProviderOptions, initializeDomain, initializeApplication, updateCalibrationControls }) {
  if (windowTarget?.document) getLayoutProvider(ELK_LAYOUT_PROVIDER_ID).elkFactory = createBrowserElkFactory(windowTarget);
  const restoredSession = restoreWorkbenchStorage({ windowTarget, logProcess, setCellConfig, getSessionSnapshot });
  applySessionPreferences(restoredSession);
  renderLayoutProviderOptions();
  const ready = initializeDomain(() => initializeApplication(restoredSession));
  updateCalibrationControls();
  return Promise.resolve(ready);
}
