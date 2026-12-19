import { escapeAttr, escapeHtml } from "./html.js";

export function bindCompareResume(button, compare) {
  if (!button) return;
  const menu = button.closest("details");
  const describe = side => side.occurrencePath.length
    ? [side.rootModuleName, ...side.occurrencePath].map(segment => segment.includes("/") ? JSON.stringify(segment) : segment).join(" / ")
    : side.moduleName;
  const short = label => label.length > 48 ? label.slice(0, 22) + "…" + label.slice(-22) : label;
  let offered;
  menu.addEventListener("toggle", () => {
    offered = menu.open && compare.readResume();
    button.hidden = !offered;
    if (!offered) return;
    const left = describe(offered.left), right = describe(offered.right);
    button.textContent = "Resume Compare · A " + short(left) + " · B " + short(right);
    button.title = "Resume Compare · A " + left + " · B " + right + "\nPair only. Reload Timing and Liberty files as needed.";
  });
  button.addEventListener("click", () => {
    menu.open = false;
    menu.querySelector("summary").focus();
    compare.resume(offered);
  });
}

export function compareModuleLabel(module) {
  const name = module.displayName || module.name;
  return module.sourceFile && !name.endsWith("[" + module.sourceFile + "]") ? name + " · " + module.sourceFile : name;
}

export function renderModuleChoices(select, modules) {
  select.innerHTML = "";
  for (const module of modules) {
    const option = document.createElement("option");
    option.value = module.name;
    option.textContent = compareModuleLabel(module);
    select.append(option);
  }
}

export async function chooseComparePeer(button, left, peers, signal) {
  if (signal?.aborted) return;
  const doc = button.ownerDocument;
  const dialog = doc.createElement("dialog");
  dialog.className = "text-input-dialog help-dialog";
  dialog.setAttribute("aria-labelledby", "chooseCompareTitle");
  dialog.innerHTML = `<form method="dialog" class="text-input-form">
    <header><h2 id="chooseCompareTitle">Choose module B</h2></header>
    <div class="help-content"><p></p><label class="panel-field">Module B<select required autofocus></select></label></div>
    <footer><button class="dialog-button" formnovalidate>Cancel</button>
      <button class="dialog-button primary" value="apply">Compare</button></footer></form>`;
  dialog.querySelector("p").textContent = "Module A · " + compareModuleLabel(left);
  const select = dialog.querySelector("select");
  renderModuleChoices(select, peers);
  const placeholder = doc.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "Select a module…";
  placeholder.disabled = true;
  select.prepend(placeholder);
  select.value = "";
  doc.body.append(dialog);
  const cancel = () => dialog.close();
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const closed = new Promise(resolve => dialog.addEventListener("close", resolve, { once: true }));
    dialog.showModal();
    await closed;
    if (!signal?.aborted && dialog.returnValue === "apply") return peers.find(module => module.name === select.value);
  } finally {
    signal?.removeEventListener("abort", cancel);
    dialog.remove();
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
