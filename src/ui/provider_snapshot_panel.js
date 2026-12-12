import { createSnapshotContractReader, normalizeSnapshotScope, PROVIDER_SNAPSHOT_LIMITS } from "../contracts/provider_snapshot.js";

const cancelled = error => error?.name === "AbortError" || error?.code === "CANCELLED";
const cancellation = "Cancelled; previous view retained";

// The provider validates each page separately. Check continuity before a
// second page can make a previously missing selection available for Compare.
function mergeRevisionPage(designId, previous, page, cursors) {
  if (previous && page.currentRevision !== previous.currentRevision) {
    throw Object.assign(new Error("Snapshot catalogue changed during pagination"), { code: "compare.snapshot-catalogue-changed" });
  }
  if (page.truncated && (!page.nextCursor || cursors.has(page.nextCursor))) {
    throw Object.assign(new Error("Snapshot catalogue cursor did not advance"), { code: "compare.snapshot-catalogue-cycle" });
  }
  const rows = new Map((previous?.revisions || []).map(row => [row.info.sourceRevision, row]));
  for (const row of page.revisions) {
    if (row.info.designId !== designId) {
      throw Object.assign(new Error("Snapshot catalogue belongs to a different design"), { code: "compare.snapshot-catalogue-design" });
    }
    if (!rows.has(row.info.sourceRevision)) rows.set(row.info.sourceRevision, row);
  }
  return { ...page, revisions: [...rows.values()] };
}

// Keep segments separate even when a canonical name contains a literal slash.
function createPathEditor(document, get) {
  const host = get("segments"), add = get("add"), raw = get("occurrence"), advanced = get("advanced");
  let parts = [];
  function parse() {
    const reader = createSnapshotContractReader();
    return reader.list(reader.parseJson(raw.value, "snapshot"), "$.occurrencePath", reader.limits.maxOccurrenceDepth, reader.text);
  }
  function sync() {
    raw.value = JSON.stringify(parts);
    raw.removeAttribute("aria-invalid");
  }
  function render(values, focusIndex, fromRaw = false) {
    parts = [...values];
    host.replaceChildren();
    add.disabled = parts.length >= PROVIDER_SNAPSHOT_LIMITS.maxOccurrenceDepth;
    const inputs = parts.map((value, index) => {
      const row = document.createElement("div"), input = document.createElement("input"), remove = document.createElement("button");
      input.value = value; input.autocomplete = "off";
      input.setAttribute("aria-label", "Instance " + (index + 1));
      input.placeholder = "Instance name";
      input.addEventListener("input", () => { parts[index] = input.value; sync(); });
      remove.type = "button"; remove.className = "mini-button"; remove.textContent = "Remove";
      remove.setAttribute("aria-label", "Remove instance " + (index + 1));
      remove.addEventListener("click", () => { parts.splice(index, 1); render(parts, index); });
      row.append(input, remove); host.append(row);
      return input;
    });
    if (!fromRaw) sync();
    if (focusIndex !== undefined) (inputs[focusIndex] || add).focus();
  }
  add.addEventListener("click", () => render([...parts, ""], parts.length));
  // Updating only on blur would move the disclosure while it is being clicked.
  raw.addEventListener("input", () => {
    try { render(parse(), undefined, true); raw.removeAttribute("aria-invalid"); }
    catch { raw.setAttribute("aria-invalid", "true"); } // A draft is only submitted and logged on Compare.
  });
  return { render, read() {
    try { return parse(); }
    catch (error) {
      advanced.open = true; raw.setAttribute("aria-invalid", "true"); raw.focus();
      throw error;
    }
  } };
}

export function createProviderSnapshotPanel({ parent, onList, onCompare, onCancel, onFailure, selections = new Map() }) {
  const document = parent.ownerDocument, button = document.createElement("button"), panel = document.createElement("dialog");
  button.type = "button"; button.className = "mini-button"; button.textContent = "Snapshots";
  panel.className = "provider-snapshot-panel"; panel.setAttribute("aria-label", "Live Snapshot Compare");
  panel.innerHTML = `<header><div><h2>Live Snapshot Compare</h2><p>Compare revisions of the same design, from A to B.</p></div>
    <button type="button" class="dialog-close" data-snapshot-close aria-label="Close snapshots">×</button></header>
    <div class="snapshot-body">
      <fieldset data-snapshot-fields>
        <div class="snapshot-revisions">
          <label>A · From<select data-snapshot-revision="left" aria-label="A revision"></select></label>
          <label>B · To<select data-snapshot-revision="right" aria-label="B revision"></select></label>
        </div>
        <div class="snapshot-list-actions"><button type="button" class="mini-button" data-snapshot-reload>Reload revisions</button>
          <button type="button" class="mini-button" data-snapshot-more hidden>Load more revisions</button></div>
        <div class="snapshot-revisions">
          <label>Module<input data-snapshot-module autocomplete="off"></label>
          <label>Root module<input data-snapshot-root autocomplete="off"></label>
        </div>
        <h3>Occurrence path</h3><p>Leave empty for the root. Enter one instance per row, including any literal slashes.</p>
        <div class="snapshot-segments" data-snapshot-segments></div>
        <button type="button" class="mini-button" data-snapshot-add>Add instance</button>
        <details data-snapshot-advanced><summary>Advanced</summary>
          <label>Occurrence path (JSON array)<textarea rows="3" data-snapshot-occurrence spellcheck="false"></textarea></label>
        </details>
      </fieldset>
    </div>
    <footer><p data-snapshot-status role="status" aria-live="polite"></p>
      <button type="button" class="dialog-button" data-snapshot-cancel disabled>Cancel</button>
      <button type="button" class="dialog-button primary" data-snapshot-compare disabled>Compare snapshots</button></footer>`;
  parent.append(button); document.body.append(panel);
  const get = name => panel.querySelector("[data-snapshot-" + name + "]");
  const selectors = [...panel.querySelectorAll("select")], path = createPathEditor(document, get);
  const compare = get("compare"), status = get("status"), fields = get("fields"), cancel = get("cancel"), more = get("more");
  const cursors = new Set();
  let disposed = false, catalogue, designId, initialScope, pending = null;

  function controls() {
    fields.disabled = Boolean(pending); cancel.disabled = !pending;
    for (const select of selectors) select.disabled = !catalogue?.revisions.length;
    compare.disabled = Boolean(pending) || !catalogue || selectors.some(select => !select.value);
    panel.setAttribute("aria-busy", String(Boolean(pending)));
  }
  function describe() {
    const messages = [];
    selectors.forEach((select, index) => {
      const saved = selections.get(designId)?.[index];
      const missing = Boolean(saved && !select.value);
      select.setAttribute("aria-invalid", String(missing));
      if (missing) messages.push((index ? "B" : "A") + " rev " + saved + (catalogue.truncated ? " not listed" : " unavailable"));
    });
    const count = catalogue.revisions.length;
    const total = catalogue.truncated ? count + " revisions shown. More available."
      : count ? count + (count === 1 ? " retained revision" : " retained revisions") : "No retained revisions.";
    status.textContent = messages.length ? messages.join(", ") +
      (catalogue.truncated ? ". Load more or select again. " : ". Select again. ") + total : total;
    controls();
  }
  function showCatalogue(value) {
    catalogue = value;
    const rows = catalogue.revisions;
    more.hidden = !catalogue.truncated || !catalogue.nextCursor;
    if (rows.length && !selections.has(designId)) {
      const revisions = rows.map(row => row.info.sourceRevision).sort((a, b) => a - b);
      selections.set(designId, [String(revisions.at(-2) ?? revisions[0]), String(revisions.at(-1))]);
    }
    selectors.forEach((select, index) => {
      const saved = selections.get(designId)?.[index];
      select.replaceChildren();
      function option(value, text) {
        const node = document.createElement("option"); node.value = value; node.textContent = text; select.append(node);
        return node;
      }
      const found = rows.some(row => String(row.info.sourceRevision) === saved);
      if (!found) option("", rows.length ? "Select revision…" : "No revisions").disabled = true;
      for (const row of rows) {
        const revision = String(row.info.sourceRevision);
        option(revision, "rev " + revision + (row.sourcePass ? " · " + row.sourcePass : ""));
      }
      select.value = found ? saved : "";
    });
    describe();
  }
  function cancelPending() {
    if (!pending) return;
    pending = null; onCancel?.(); status.textContent = cancellation; controls();
  }
  async function run(operation, action) {
    if (disposed || pending) return;
    const ticket = {}, current = () => !disposed && pending === ticket && panel.open;
    pending = ticket; controls(); status.textContent = "Loading…";
    try { await action(current); }
    catch (error) {
      if (!current()) return;
      if (cancelled(error)) { status.textContent = cancellation; return; }
      const invalid = operation === "compare.snapshot.scope";
      if (operation === "compare.snapshot.list") {
        catalogue = null; more.hidden = true; cursors.clear();
        status.textContent = "Could not load snapshots. Use Reload revisions to retry. See Process Log.";
      } else {
        status.textContent = invalid ? "Check module names and enter a nonempty name for each instance." : "Snapshot operation failed. See Process Log.";
      }
      const [fromRevision, toRevision] = selections.get(designId)?.map(Number) || [];
      onFailure?.(error, { operation, designId, fromRevision, toRevision,
        code: invalid ? "compare.snapshot-scope-invalid" : error?.code || operation + "-failed" });
    } finally { if (pending === ticket) { pending = null; controls(); } }
  }
  function list(append = false) {
    if (append && !catalogue?.nextCursor) return;
    return run("compare.snapshot.list", async current => {
      const previous = append ? catalogue : null;
      // An interrupted append can be retried from the same committed cursor.
      if (!append) { catalogue = null; more.hidden = true; cursors.clear(); }
      const result = await onList(previous?.nextCursor ?? null);
      if (!current()) return;
      const merged = mergeRevisionPage(designId, previous, result, cursors);
      if (merged.nextCursor) cursors.add(merged.nextCursor);
      showCatalogue(merged);
    });
  }
  selectors.forEach((select, index) => select.addEventListener("change", () => {
    if (!pending && catalogue && select.value) { selections.get(designId)[index] = select.value; describe(); }
  }));
  button.addEventListener("click", () => {
    get("module").value = initialScope.moduleName; get("root").value = initialScope.rootModuleName;
    path.render(initialScope.occurrencePath || []); get("advanced").open = false;
    if (!panel.open) panel.showModal();
    void list();
  });
  get("reload").addEventListener("click", () => { void list(); });
  more.addEventListener("click", () => { void list(true); });
  compare.addEventListener("click", () => {
    if (compare.disabled) return;
    let from, to;
    try {
      const occurrencePath = path.read();
      const scope = select => normalizeSnapshotScope({ designId, sourceRevision: Number(select.value),
        moduleName: get("module").value, rootModuleName: get("root").value, occurrencePath });
      [from, to] = selectors.map(scope);
    } catch (error) { void run("compare.snapshot.scope", () => { throw error; }); return; }
    void run("compare.snapshot.open", async current => {
      const result = await onCompare({ from, to, catalogue });
      if (!current()) return;
      if (result?.status === "failed" && result.unavailableRevision) {
        showCatalogue({ ...catalogue, revisions: catalogue.revisions.filter(row => row.info.sourceRevision !== result.unavailableRevision) });
        status.textContent = "Snapshot comparison failed. Previous view retained. " + status.textContent;
        return;
      }
      status.textContent = result?.status === "committed" ? result.partial ? "Snapshot pair ready; presentation needs refresh" : "Snapshot pair ready"
        : result?.status === "failed" ? "Snapshot comparison failed. Previous view retained; see Process Log." : cancellation;
      if (result?.status === "committed") { pending = null; controls(); panel.close(); }
    });
  });
  cancel.addEventListener("click", cancelPending);
  get("close").addEventListener("click", () => { cancelPending(); panel.close(); });
  panel.addEventListener("cancel", cancelPending);
  panel.addEventListener("close", () => { if (!panel.open) { cancelPending(); if (!disposed) button.focus(); } });
  return Object.freeze({
    setSource(value) {
      cancelPending();
      if (panel.open) panel.close();
      designId = value.designId; initialScope = value.scope; catalogue = null;
    },
    dispose() {
      if (disposed) return;
      disposed = true; cancelPending(); button.remove(); panel.remove();
    }
  });
}
