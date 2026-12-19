// Keep this warning separate from transient navigation and render messages.
export function showSessionSaveNotice(document, failure, retry) {
  const notice = document?.getElementById("sessionSaveNotice");
  if (!notice) return;
  notice.hidden = !failure;
  notice.querySelector("button").onclick = failure ? retry : null;
  if (!failure) return;
  const warning = failure.marked ? "Refreshing will lose the latest changes." : "Refreshing may reopen an older design.";
  notice.querySelector("span").textContent = `Unsaved · ${(failure.name || "Netlist").slice(0, 120)}. ${warning}`;
}

export function choosePreviousSession(document, unsavedName, previousName) {
  const dialog = document?.getElementById("sessionRecovery");
  if (!dialog) return false;
  document.getElementById("sessionUnsavedName").textContent = unsavedName
    ? `This tab could not save the latest changes to ${unsavedName}.`
    : "This tab could not save the latest changes.";
  const previous = document.getElementById("sessionPreviousName");
  previous.hidden = !previousName;
  previous.textContent = previousName ? `Last saved copy · ${previousName}` : "";
  dialog.querySelector('[value="previous"]').hidden = !previousName;
  document.getElementById("sessionRecoveryHint").textContent = previousName
    ? "Restore the older copy or start with an empty workspace and open your original files."
    : "No saved copy is available. Start with an empty workspace and reopen your original files.";
  return new Promise(resolve => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "previous"), { once: true });
    dialog.showModal();
  });
}
