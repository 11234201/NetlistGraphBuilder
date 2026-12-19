import { createQuickInputController } from "../ui/quick_input_controller.js";
import { createNetlistImportBatch, parseJsonAttachmentFile } from "../domains/netlist/parse_runtime.js";
import { readAigLevelFile } from "./aig_level_input.js";
import { createQuickInputElements } from "../ui/workbench_elements.js";

import { bindRemoteWorkbench } from "./remote_workbench.js";
export { remoteNetlistContext } from "./remote_netlist_context.js";

export function bindWorkbenchInput({ elements, document, windowTarget, importRequests,
  domainWorkbench, createRemoteNavigation, clearSearch, browserDownload,
  loadNetlistText, loadLibertyText, setStatus, logProcess, ...actions }) {
  const { imports } = domainWorkbench;
  const readers = { aig: imports.openAigText, level: imports.loadLevelText, liberty: loadLibertyText };
  const loadText = (text, options) => imports.route(options.kind, () =>
    (readers[options.kind] || loadNetlistText)(text, options));
  const quickInput = createQuickInputController({elements:createQuickInputElements(elements,document.body),
    createNetlistImportBatch, parseJsonAttachmentFile,
    revealFailures: actions.processLogController?.revealFailures,
    windowTarget,importRequests,getInputPriority:imports.priority,getLevelTarget:imports.levelTarget,readLevelFile:readAigLevelFile,loadText,setStatus,logProcess});
  const navigation = createRemoteNavigation({
    domainWorkbench, search: actions.search, clearSearch, document, download: browserDownload
  });
  return () => bindRemoteWorkbench({
    document, windowTarget, importRequests, loadText, priority: imports.priority,
    setStatus, logProcess, quickInput, domainWorkbench, navigation,
    downloadText: (text, name, mime) => browserDownload.text(text, name, mime),
    downloadSvg: ({ text, name }) => browserDownload.text(text, name, "image/svg+xml"),
    ...actions
  });
}
