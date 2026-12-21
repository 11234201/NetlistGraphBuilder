import { captureDialogFocus } from "./dialog_focus.js";
import { escapeHtml } from "./html.js";

function resetMessage({ cells, operators, settings }) {
  const counts = [[cells, "cell"], [operators, "operator"], [settings, "setting"]]
    .filter(([count]) => count)
    .map(([count, label]) => `${count} ${label}${count === 1 ? "" : "s"}`);
  return `This will remove all saved Cell Config entries from this browser (${counts.join(", ")}). This cannot be undone.`;
}

export async function confirmCellConfigChange(document, { fileName, conflicts, summary }) {
  const restoreFocus = captureDialogFocus(document);
  const dialog = document.createElement("dialog");
  const message = conflicts
    ? `Importing “${fileName}” will replace ${conflicts.length} saved ${conflicts.length === 1 ? "entry" : "entries"}.`
    : resetMessage(summary);
  dialog.className = "text-input-dialog cell-config-confirmation";
  dialog.setAttribute("aria-labelledby", "cellConfigConfirmTitle");
  dialog.setAttribute("aria-describedby", "cellConfigConfirmMessage");
  dialog.innerHTML = `<form method="dialog" class="text-input-form">
    <header><h2 id="cellConfigConfirmTitle">${conflicts ? "Replace saved definitions?" : "Reset all definitions?"}</h2></header>
    <div class="confirmation-body">
      <p id="cellConfigConfirmMessage">${escapeHtml(message)}</p>
      ${conflicts ? `<ul>${conflicts.map(name => `<li>${escapeHtml(name)}</li>`).join("")}</ul>` : ""}
    </div>
    <footer>
      <button class="dialog-button" value="cancel" autofocus>Cancel</button>
      <button class="dialog-button primary" value="confirm">${conflicts ? "Replace definitions" : "Reset all definitions"}</button>
    </footer>
  </form>`;
  document.body.append(dialog);
  try {
    const closed = new Promise(resolve => dialog.addEventListener("close", resolve, { once: true }));
    dialog.showModal();
    await closed;
    return dialog.returnValue === "confirm";
  } finally {
    dialog.remove();
    restoreFocus();
  }
}
