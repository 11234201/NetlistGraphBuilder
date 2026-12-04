import { escapeAttr, escapeHtml } from "./html.js";

export function renderModuleChoices(select, modules) {
  select.innerHTML = "";
  for (const module of modules) {
    const option = document.createElement("option");
    option.value = module.name;
    option.textContent = module.displayName;
    select.append(option);
  }
}

export function renderCompareOutputChoices(select, left, right, outputName) {
  const rightOutputs = new Set(right.ports.filter(port => port.direction === "output").map(port => port.name));
  const outputs = left.ports.filter(port => port.direction === "output" && rightOutputs.has(port.name));
  select.innerHTML = `<option value="">Whole module</option>${outputs.map(port =>
    `<option value="${escapeAttr(port.name)}">${escapeHtml(port.displayName)}</option>`).join("")}`;
  select.value = outputName || "";
}

export function updateCompareModeControls(elements, active, options = {}) {
  elements.comparePanel.hidden = !active;
  elements.compareMount.hidden = !active;
  elements.mount.hidden = active;
  if (active) elements.compareButton.classList.add("is-active");
  else elements.compareButton.classList.remove("is-active");
  elements.compareButton.textContent = active ? "Single" : "Compare";
  elements.compareButton.title = active ? "Return to Single" : "Compare two modules";
  elements.compareButton.setAttribute("aria-pressed", String(active));
  if (elements.netlistConnectionModeSelect) elements.netlistConnectionModeSelect.value = options.connectionMode;
  if (!active) return;
  elements.compareLayoutSelect.value = options.layout;
  elements.syncCompareInput.checked = options.synchronized;
  elements.syncCompareSelectionInput.checked = options.selectionSynchronized;
  elements.syncCompareFocusInput.checked = options.focusedRootsSynchronized !== false;
  elements.coneDepthInput.disabled = !options.outputName;
}
