import { createDefaultDomainRegistry } from "../bootstrap/default_domains.js";
import { createRenderGeneration } from "../render/renderGeneration.js";
import { createWorkspaceServices } from "./workspace_services.js";
import { createBrowserActivity } from "./workspace_activity.js";
import { createWorkbenchCommandRouter } from "./workbench_command_router.js";

export function createBrowserWorkspace(logProcess) {
  const domainRegistry = createDefaultDomainRegistry();
  const activity = createBrowserActivity(logProcess);
  return {
    ...createWorkspaceServices(activity),
    renderGeneration: createRenderGeneration(),
    activity,
    domainRegistry,
    netlistFeature: domainRegistry.require("netlist"),
    domainRouter: createWorkbenchCommandRouter()
  };
}
