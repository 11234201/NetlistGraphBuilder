import { installWorkspaceComputeWorker } from "../domains/netlist/workspace_compute_worker.js";
import { buildModuleWorkspace } from "./moduleWorkspace.js";
import { buildWorkerCompareSide } from "./compareWorkspace.js";
import { applyWorkspaceOverrides } from "./layoutWorkspace.js";
import { createWorkspaceArtifactCache } from "./workspaceArtifactCache.js";

installWorkspaceComputeWorker(self, {
  build: buildModuleWorkspace, buildSide: buildWorkerCompareSide,
  adjust: applyWorkspaceOverrides, createCache: createWorkspaceArtifactCache
});
