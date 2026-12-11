import { createQuickInputController } from "../ui/quick_input_controller.js";
import { readAigLevelFile } from "./aig_level_input.js";
import { createQuickInputElements } from "../ui/workbench_elements.js";

import { bindRemoteWorkbench } from "./remote_workbench.js";
export { remoteNetlistContext } from "./remote_netlist_context.js";

export function bindWorkbenchInput({ elements, document, windowTarget, importRequests,
  imports, loadNetlistText, loadLibertyText, setStatus, logProcess, ...actions }) {
  const readers = { aig: imports.openAigText, level: imports.loadLevelText, liberty: loadLibertyText };
  const loadText = (text, options) => imports.route(options.kind, () =>
    (readers[options.kind] || loadNetlistText)(text, options));
  const quickInput = createQuickInputController({elements:createQuickInputElements(elements,document.body),
    windowTarget,importRequests,getInputPriority:imports.priority,getLevelTarget:imports.levelTarget,readLevelFile:readAigLevelFile,loadText,setStatus,logProcess});
  return () => bindRemoteWorkbench({document,windowTarget,importRequests,loadText,priority:imports.priority,setStatus,logProcess,quickInput,...actions});
}
