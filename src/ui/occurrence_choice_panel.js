import { escapeAttr, escapeHtml } from "./html.js";

/** Render an explicit occurrence choice when a module definition is ambiguous. */
export function renderOccurrenceChoices(occurrences = [], moduleName = "", { minimum = 2 } = {}) {
  const choices = (occurrences || []).filter((item) => item?.occurrencePath?.length);
  if (choices.length < minimum) return "";
  const title = `Choose an occurrence context for ${moduleName || "this module"}`;
  const buttons = choices.map((occurrence) => {
    const path = JSON.stringify(occurrence.occurrencePath);
    const root = occurrence.rootModuleName || moduleName;
    const displayPath = occurrence.occurrencePath.join(" / ");
    const label = [root, displayPath].filter(Boolean).join(" / ");
    return `<button type="button" class="module-occurrence-choice" data-occurrence-module="${escapeAttr(occurrence.moduleName || moduleName)}" data-occurrence-root="${escapeAttr(root)}" data-occurrence-path="${escapeAttr(path)}" title="${escapeAttr(label)}"><span>${escapeHtml(label)}</span></button>`;
  }).join("");
  return `<section class="module-occurrence-choices-panel" aria-label="${escapeAttr(title)}"><strong>${escapeHtml(title)}</strong><div class="module-occurrence-choices">${buttons}</div></section>`;
}

export function chooseOccurrence(document, occurrences, moduleName, truncated = false) {
  const dialog = document.createElement("dialog");
  dialog.className = "occurrence-choice-dialog";
  dialog.setAttribute("aria-label", "Choose a parent occurrence");
  dialog.innerHTML = renderOccurrenceChoices(occurrences, moduleName, { minimum: 1 });
  if (truncated) {
    const notice = document.createElement("p");
    notice.textContent = "Only the listed part of the hierarchy was searched. Other parent instances may exist.";
    dialog.prepend(notice);
  }
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancel";
  dialog.append(cancel);
  return new Promise((resolve) => {
    let selected = null;
    dialog.addEventListener("close", () => { dialog.remove(); resolve(selected); }, { once: true });
    dialog.addEventListener("click", event => {
      const option = event.target.closest("[data-occurrence-path]");
      if (option) selected = occurrences.find(item => item.rootModuleName === option.dataset.occurrenceRoot &&
        JSON.stringify(item.occurrencePath) === option.dataset.occurrencePath) || null;
      if (option || event.target === cancel) dialog.close();
    });
    document.body.append(dialog);
    try { dialog.showModal(); }
    catch (error) { dialog.remove(); throw error; }
  });
}
