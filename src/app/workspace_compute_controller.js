import { installWorkspaceComputeWorker } from "../domains/netlist/workspace_compute_worker.js";
import { buildModuleWorkspace } from "./moduleWorkspace.js";
import { buildWorkerCompareSide } from "./compareWorkspace.js";
import { applyWorkspaceOverrides } from "./layoutWorkspace.js";
import { createWorkspaceArtifactCache } from "./workspaceArtifactCache.js";
import { createBrowserElkFactory } from "../platform/elk_runtime.js";
import { getLayoutProvider } from "../layout/layoutProvider.js";
import { ELK_LAYOUT_PROVIDER_ID } from "../layout/elkLayoutProvider.js";

getLayoutProvider(ELK_LAYOUT_PROVIDER_ID).elkFactory = createBrowserElkFactory(self);
installWorkspaceComputeWorker(self, {
  build: buildModuleWorkspace, buildSide: buildWorkerCompareSide,
  adjust: applyWorkspaceOverrides, createCache: createWorkspaceArtifactCache
});
