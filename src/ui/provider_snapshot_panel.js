import { createSnapshotContractReader } from "../contracts/provider_snapshot.js";

// Native DOM only. The application owns Provider requests, cancellation,
// source installation and diagnostics; user-controlled labels stay text nodes.
export function createProviderSnapshotPanel({ parent, onList, onCompare, onCancel, onFailure }) {
  const document = parent.ownerDocument, button = document.createElement("button"), panel = document.createElement("dialog");
  button.type = "button"; button.className = "mini-button"; button.textContent = "Snapshots";
  panel.className = "provider-snapshot-panel"; panel.setAttribute("aria-label", "Live Snapshot Compare");
  panel.innerHTML = `<form method="dialog"><strong>Live Snapshot Compare</strong><button value="close" aria-label="Close snapshots">×</button></form>
    <p>Compare retained revisions of the same design.</p>
    <div class="snapshot-revisions"><label>A revision <select data-snapshot-revision="left"></select></label><label>B revision <select data-snapshot-revision="right"></select></label></div>
    <label>Module <input data-snapshot-module autocomplete="off"></label>
    <label>Root module <input data-snapshot-root autocomplete="off"></label>
    <label>Occurrence path (JSON array) <input data-snapshot-occurrence autocomplete="off"></label>
    <p data-snapshot-status role="status" aria-live="polite"></p>
    <div><button type="button" data-snapshot-reload>Reload revisions</button> <button type="button" data-snapshot-compare>Compare snapshots</button> <button type="button" data-snapshot-cancel>Cancel</button></div>`;
  parent.append(button); document.body.append(panel);
  const left = panel.querySelector('[data-snapshot-revision="left"]'), right = panel.querySelector('[data-snapshot-revision="right"]');
  const moduleInput = panel.querySelector("[data-snapshot-module]"), rootInput = panel.querySelector("[data-snapshot-root]");
  const pathInput = panel.querySelector("[data-snapshot-occurrence]"), status = panel.querySelector("[data-snapshot-status]");
  const compare = panel.querySelector("[data-snapshot-compare]"), reload = panel.querySelector("[data-snapshot-reload]");
  let disposed = false, catalogue, designId, initialScope;
  function busy(value) {
    compare.disabled = Boolean(value) || !catalogue?.revisions?.length; reload.disabled = Boolean(value);
    panel.setAttribute("aria-busy", String(Boolean(value)));
  }
  async function run(action) {
    busy(true); status.textContent = "Loading…";
    try { await action(); }
    catch (error) { if (!disposed && error?.name !== "AbortError" && error?.code !== "CANCELLED") { status.textContent = "Snapshot operation failed. See Process Log."; onFailure?.(error); } }
    finally { if (!disposed) busy(false); }
  }
  async function list() {
    catalogue = await onList();
    if (disposed) return;
    for (const select of [left, right]) {
      const current = select.value; select.replaceChildren();
      for (const row of catalogue.revisions) {
        const option = document.createElement("option"); option.value = String(row.info.sourceRevision);
        option.textContent = `rev ${row.info.sourceRevision}${row.sourcePass ? " · " + row.sourcePass : ""}`; select.append(option);
      }
      if ([...select.options].some(option => option.value === current)) select.value = current;
    }
    const revisions = catalogue.revisions.map(row => row.info.sourceRevision).sort((a, b) => a - b);
    left.value = String(revisions[Math.max(0, revisions.length - 2)] ?? ""); right.value = String(revisions.at(-1) ?? "");
    status.textContent = `${revisions.length} retained revision(s)`; compare.disabled = !revisions.length;
  }
  button.addEventListener("click", () => {
    moduleInput.value = initialScope.moduleName; rootInput.value = initialScope.rootModuleName;
    pathInput.value = JSON.stringify(initialScope.occurrencePath || []);
    if (!panel.open) panel.showModal(); void run(list);
  });
  reload.addEventListener("click", () => { void run(list); });
  compare.addEventListener("click", () => { void run(async () => {
    let occurrencePath;
    try { occurrencePath = createSnapshotContractReader().parseJson(pathInput.value); }
    catch (cause) { throw Object.assign(new Error("Occurrence path must be a JSON array of canonical instance names", { cause }), { code: "compare.snapshot-scope-invalid" }); }
    const scope = revision => ({ designId, sourceRevision: Number(revision), moduleName: moduleInput.value,
      rootModuleName: rootInput.value, occurrencePath });
    const result = await onCompare({ from: scope(left.value), to: scope(right.value), catalogue });
    if (!disposed) {
      status.textContent = result?.status === "committed" ? result.partial ? "Snapshot pair ready; presentation needs refresh" : "Snapshot pair ready"
        : result?.status === "failed" ? "Snapshot comparison failed. Previous view retained; see Process Log." : "Cancelled; previous view retained";
      if (result?.status === "committed" && panel.open) panel.close();
    }
  }); });
  panel.querySelector("[data-snapshot-cancel]").addEventListener("click", () => { onCancel?.(); status.textContent = "Cancelled; previous view retained"; });
  panel.addEventListener("close", () => onCancel?.());
  return Object.freeze({ setSource(value) { designId = value.designId; initialScope = value.scope; },
    dispose() { if (disposed) return; disposed = true; onCancel?.(); button.remove(); panel.remove(); } });
}
