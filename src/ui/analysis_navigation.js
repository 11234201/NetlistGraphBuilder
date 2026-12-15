import { continuousListAt } from "./continuous_list.js";

// Only an explicit result action opens the Inspector. Background jobs and
// object selection leave the current drawer and keyboard focus alone.
export function bindAnalysisNavigation({ document, shell, inspector }) {
  const navigator = document.querySelector("#navigatorPanel");
  const panel = document.querySelector("#inspectorPanel");
  const listeners = [];
  function bind(origin, list, target, netlist) {
    if (!origin || !list || !target) return;
    let previous = null;
    const resultKey = button => button?.dataset.reconResult ?? button?.dataset.aigAnalysisSelect;
    const open = () => {
      if (netlist) inspector.showResult();
      const fromList = !navigator.hidden && list.querySelector('[aria-pressed="true"][data-recon-result], [aria-current="true"][data-aig-analysis-select]');
      const position = navigator.scrollTop;
      const opening = panel.hidden;
      if (opening) shell.setPanelOpen("inspector", true);
      previous = fromList && navigator.hidden ? {
        id: resultKey(fromList), position,
        index: fromList.closest?.("[data-list-index]")?.dataset.listIndex,
        ref: fromList.closest?.("[data-continuous-list]")?.dataset.continuousList
      } : null;
      if (opening || panel.contains(document.activeElement) || document.activeElement === document.body) {
        target.querySelector('[data-recon-action="locate"], [data-aig-analysis-action="locate"]')?.focus({ preventScroll: true });
      }
    };
    const back = event => {
      if (netlist && event.type === "analysis-return") inspector.returnToObject();
      const saved = previous;
      previous = null;
      const object = target.querySelector("[data-inspector-summary], [data-aig-inspected-id]");
      if (saved && !object && navigator.hidden) {
        shell.setPanelOpen("navigator", true);
        if (saved.ref && saved.index !== undefined) {
          const host = [...list.querySelectorAll("[data-continuous-list]")].find(el => el.dataset.continuousList === saved.ref);
          continuousListAt(host)?.goTo(Number(saved.index), { focus: false });
        }
        const row = [...list.querySelectorAll("[data-recon-result], [data-aig-analysis-select]")]
          .find(button => resultKey(button) === saved.id);
        navigator.scrollTop = saved.position;
        (row || list.querySelector("button:not(:disabled)"))?.focus({ preventScroll: true });
      } else if (!target.contains(document.activeElement) || !document.activeElement?.hasAttribute?.("data-aig-related")) {
        target.querySelector('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
      }
    };
    for (const [type, handler] of [["analysis-open", open], ["analysis-return", back], ["analysis-clear", back]]) {
      origin.addEventListener(type, handler);
      listeners.push(() => origin.removeEventListener(type, handler));
    }
  }
  const analysis = document.querySelector("#netlistAnalysis");
  const domain = document.querySelector("#domainInspector");
  bind(analysis, analysis, document.querySelector("#selectionDetails"), true);
  bind(domain, document.querySelector("#domainNavigator"), domain, false);
  return () => { for (const remove of listeners) remove(); };
}
