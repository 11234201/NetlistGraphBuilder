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

export function chooseSessionModule(document, { names, missing, signal }) {
  const dialog = document.getElementById("sessionSourceRecovery");
  const select = document.getElementById("sessionSourceModule");
  document.getElementById("sessionSourceHint").textContent = `Module “${missing}” is missing. Choose a module from the saved source.`;
  select.replaceChildren();
  for (const name of names) {
    const option = document.createElement("option");
    option.value = option.textContent = name;
    select.append(option);
  }
  if (signal?.aborted) return;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise(resolve => {
    const cancel = () => dialog.close("empty");
    dialog.addEventListener("close", () => {
      signal?.removeEventListener("abort", cancel);
      resolve(dialog.returnValue === "open" ? select.value : null);
      select.replaceChildren();
    }, { once: true });
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

export function choosePreviousSession(document, unsavedName, previousName, unreadable = false) {
  const dialog = document?.getElementById("sessionRecovery");
  if (!dialog) return false;
  if (unreadable) document.getElementById("sessionRecoveryTitle").textContent = "The saved session could not be read";
  document.getElementById("sessionUnsavedName").textContent = unsavedName
    ? `This tab could not save the latest changes to ${unsavedName}.`
    : unreadable ? "The saved data will be retained until you open another design."
    : "This tab could not save the latest changes.";
  const previous = document.getElementById("sessionPreviousName");
  previous.hidden = !previousName;
  previous.textContent = previousName ? `Last saved copy · ${previousName}` : "";
  dialog.querySelector('[value="previous"]').hidden = !previousName;
  document.getElementById("sessionRecoveryHint").textContent = previousName
    ? "Restore the older copy or start with an empty workspace and open your original files."
    : unreadable ? "Open your original files to continue."
    : "No saved copy is available. Start with an empty workspace and reopen your original files.";
  return new Promise(resolve => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "previous"), { once: true });
    dialog.showModal();
  });
}
