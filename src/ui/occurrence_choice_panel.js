import { escapeAttr, escapeHtml } from "./html.js";
import { mountContinuousList } from "./continuous_list.js";

const windowThreshold = 32;
const occurrenceKey = item => JSON.stringify([item.rootModuleName, item.occurrencePath]);

function choiceButton(occurrence, moduleName) {
  const path = JSON.stringify(occurrence.occurrencePath);
  const root = occurrence.rootModuleName || moduleName;
  const label = [root, ...occurrence.occurrencePath].filter(Boolean).join(" / ");
  return `<button type="button" class="module-occurrence-choice" data-occurrence-module="${escapeAttr(occurrence.moduleName || moduleName)}" data-occurrence-root="${escapeAttr(root)}" data-occurrence-path="${escapeAttr(path)}" title="${escapeAttr(label)}"><span>${escapeHtml(label)}</span></button>`;
}

export function filterOccurrenceChoices(choices, query, listed) {
  const term = query.trim().toLocaleLowerCase();
  if (!term) return choices;
  // The inline chooser follows the exact tree rows, including matches on
  // ancestors and descendants. The dialog searches its own original paths.
  if (listed) return choices.filter(item => listed.has(occurrenceKey(item)));
  return choices.filter(item => [item.moduleName, item.rootModuleName, ...item.occurrencePath, ...item.displayPath || []]
    .some(value => value?.toLocaleLowerCase().includes(term)));
}

/** Render an explicit occurrence choice when a module definition is ambiguous. */
export function renderOccurrenceChoices(occurrences = [], moduleName = "", { minimum = 2, shell = false } = {}) {
  const choices = (occurrences || []).filter((item) => item?.occurrencePath?.length);
  if (choices.length < minimum) return "";
  const title = `Choose an occurrence context for ${moduleName || "this module"}`;
  const buttons = shell ? "" : choices.map(item => choiceButton(item, moduleName)).join("");
  return `<section class="module-occurrence-choices-panel" aria-label="${escapeAttr(title)}"><strong>${escapeHtml(title)}</strong><div class="module-occurrence-choices">${buttons}</div></section>`;
}

export function mountOccurrenceChoices(host, occurrences, moduleName, { minimum = 2, onFailure, dialog = false } = {}) {
  const choices = occurrences.filter(item => item.occurrencePath?.length);
  host.innerHTML = renderOccurrenceChoices(choices, moduleName, { minimum, shell: true });
  if (choices.length < minimum) return null;
  const rows = host.querySelector(".module-occurrence-choices");
  let list, last;
  function filter(query, readListed) {
    if (last === query) return;
    const result = filterOccurrenceChoices(choices, query, readListed?.());
    list?.destroy();
    list = null;
    rows.scrollTop = 0;
    if (!result.length) rows.textContent = "No matching listed occurrences";
    else if (result.length <= windowThreshold) rows.innerHTML = result.map(item => choiceButton(item, moduleName)).join("");
    else list = mountContinuousList(rows, {
      label: "Listed occurrences", scrollRoot: rows, count: result.length, estimate: 32, footer: false, numbers: false,
      keyAt: i => occurrenceKey(result[i]), renderRow: i => choiceButton(result[i], moduleName),
      onError: ({ error }) => onFailure(error)
    });
    last = query;
  }
  if (dialog) {
    const input = host.ownerDocument.createElement("input");
    input.type = "search";
    input.className = "module-hierarchy-filter";
    input.placeholder = "Filter listed occurrences…";
    input.setAttribute("aria-label", "Filter listed occurrences");
    input.autofocus = true;
    let composing = false;
    const apply = () => {
      try { filter(input.value); } catch (error) { onFailure(error); }
    };
    input.addEventListener("compositionstart", () => { composing = true; });
    input.addEventListener("compositionend", () => { composing = false; apply(); });
    input.addEventListener("input", event => { if (!composing && !event.isComposing) apply(); });
    rows.before(input);
  }
  filter("");
  return { moduleName, filter, destroy() { list?.destroy(); host.replaceChildren(); } };
}

export function chooseOccurrence(document, occurrences, moduleName, truncated = false) {
  const dialog = document.createElement("dialog");
  dialog.className = "occurrence-choice-dialog";
  dialog.setAttribute("aria-label", "Choose a parent occurrence");
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "dialog-button";
  cancel.textContent = "Cancel";
  return new Promise((resolve, reject) => {
    let selected = null, choices;
    const fail = error => {
      reject(error);
      choices?.destroy();
      dialog.remove();
    };
    dialog.addEventListener("close", () => { choices?.destroy(); dialog.remove(); resolve(selected); }, { once: true });
    dialog.addEventListener("click", event => {
      const option = event.target.closest("[data-occurrence-path]");
      if (option) selected = occurrences.find(item => item.rootModuleName === option.dataset.occurrenceRoot &&
        JSON.stringify(item.occurrencePath) === option.dataset.occurrencePath) || null;
      if (option || event.target === cancel) dialog.close();
    });
    document.body.append(dialog);
    try {
      choices = mountOccurrenceChoices(dialog, occurrences, moduleName, { minimum: 1, dialog: true, onFailure: fail });
      if (!dialog.isConnected) { choices?.destroy(); return; }
      if (truncated) {
        const notice = document.createElement("p");
        notice.textContent = "Only the listed part of the hierarchy was searched. Other parent instances may exist.";
        dialog.prepend(notice);
      }
      dialog.append(cancel);
      dialog.showModal();
    } catch (error) { fail(error); }
  });
}
