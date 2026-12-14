import { createInspectorController } from "../../src/app/inspector_controller.js";
import { createProviderSourceInspector } from "../../src/app/provider_source_inspector.js";

export function detailsElement() {
  return { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
}

export function inspectorFixture(module, graph, { services, ...queries }) {
  const details = detailsElement();
  const state = {
    graph, fullGraph: graph, currentModule: module, design: { modules: [module] }, timingBadgeChoices: {},
    compare: { fullGraphs: { left: graph, right: graph }, graphs: { left: graph, right: graph },
      timingBadgeChoices: { left: {}, right: {} } }
  };
  const controller = createInspectorController({ state, elements: { details }, ...queries,
    services: { updateCellDefinitionControls() {}, getNodeInstance() {}, ...services } });
  return { state, graph, details, controller };
}

export function projectedInspector(graph, scope, details, { snapshot = () => null, ...options }) {
  return createProviderSourceInspector({
    query: { snapshot }, readDisplayGraph: () => graph, readScope: () => scope, readDetails: () => details, ...options
  });
}
