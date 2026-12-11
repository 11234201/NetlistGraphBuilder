import test from "node:test";
import assert from "node:assert/strict";
import { createLiveProviderStatus } from "../../src/ui/live_provider_status.js";

function fixture() {
  const document = { createElement(tag) { return { tagName: tag, ownerDocument: document, attributes: {}, children: [], listeners: new Map(),
    textContent: "", style: {}, hidden: false, disabled: false, setAttribute(key, value) { this.attributes[key] = value; },
    append(...values) { this.children.push(...values); }, addEventListener(type, listener) { this.listeners.set(type, listener); },
    removeEventListener(type, listener) { if (this.listeners.get(type) === listener) this.listeners.delete(type); },
    remove() { this.removed = true; }, click() { return this.listeners.get("click")?.(); } }; } };
  const statusBar = document.createElement("span"); statusBar.textContent = "Current workflow status"; statusBar.parentElement = {};
  statusBar.insertAdjacentElement = (where, element) => { assert.equal(where, "afterend"); statusBar.adjacent = element; };
  return statusBar;
}

test("Live status mounts alongside the existing status text, presents revisions and timing as text, and does not own application state", () => {
  const statusBar = fixture(), callbacks = [];
  const view = createLiveProviderStatus({ statusBar, onRefresh: () => callbacks.push("design"), onTiming: () => callbacks.push("timing") });
  assert.equal(statusBar.adjacent, view.element); assert.equal(view.element.attributes["aria-live"], "polite");
  const model = { designId: "<chip&name>", displayedRevision: 10, availableRevision: 11, timingText: "Stale timing (rev 10 ≠ current rev 11)" };
  view.render(model);
  const [caption, timing, error, refresh, refreshTiming] = view.element.children;
  assert.equal(caption.textContent, "Live <chip&name> · displayed rev 10 · revision 11 available");
  assert.equal(timing.textContent, model.timingText); assert.equal(error.hidden, true);
  assert.equal(view.element.style.display, "inline-flex");
  assert.equal(statusBar.textContent, "Current workflow status");
  refresh.click(); refreshTiming.click(); assert.deepEqual(callbacks, ["design", "timing"]);
  assert.equal(model.displayedRevision, 10); view.dispose();
});

test("loading/error states are bounded presentation data and only loading disables callbacks", () => {
  const statusBar = fixture(); let refreshed = 0;
  const view = createLiveProviderStatus({ statusBar, onRefresh: () => refreshed++ });
  view.render({ loading: true, error: "e".repeat(3000) });
  const [caption, , error, refresh, refreshTiming] = view.element.children;
  assert.match(caption.textContent, /Loading/); assert.equal(error.textContent.length, 2048);
  assert.equal(view.element.attributes["aria-busy"], "true"); assert.equal(refresh.disabled, true);
  assert.equal(refreshTiming.hidden, true); refresh.click(); assert.equal(refreshed, 0);
  view.render({ designId: "chip", displayedRevision: 11, availableRevision: 11 });
  assert.doesNotMatch(caption.textContent, /available/); assert.equal(error.hidden, true);
  refresh.click(); assert.equal(refreshed, 1); view.render({}); assert.equal(view.element.hidden, true); view.dispose();
});

test("dispose removes only owned elements/listeners and late render/click cannot change status or call application work", () => {
  const statusBar = fixture(); let count = 0;
  const view = createLiveProviderStatus({ statusBar, onRefresh: () => count++ });
  const refresh = view.element.children[3]; view.render({ designId: "chip", displayedRevision: 1 });
  const caption = view.element.children[0].textContent;
  view.dispose(); view.dispose(); view.render({ designId: "new" }); refresh.click();
  assert.equal(view.element.removed, true); assert.equal(refresh.listeners.size, 0); assert.equal(count, 0);
  assert.equal(view.element.children[0].textContent, caption); assert.equal(statusBar.textContent, "Current workflow status");
});

test("view callbacks preserve original exceptions for their owning application boundary", () => {
  const original = new Error("refresh failed"), view = createLiveProviderStatus({ statusBar: fixture(), onRefresh: () => { throw original; } });
  assert.throws(() => view.element.children[3].click(), error => error === original); view.dispose();
  assert.throws(() => createLiveProviderStatus({ statusBar: null }), TypeError);
});

test("unavailable timing capability and a newer source revision disable the owning timing action", () => {
  let calls = 0;
  const view = createLiveProviderStatus({ statusBar: fixture(), onTiming: () => calls++ });
  const button = view.element.children[4];
  view.render({ designId: "chip", displayedRevision: 1, availableRevision: 2, canRefreshTiming: false });
  button.click(); assert.equal(calls, 0); assert.equal(button.disabled, true);
  view.render({ designId: "chip", hasTiming: false }); assert.equal(button.hidden, true);
  view.render({ designId: "chip", canRefreshTiming: true }); button.click(); assert.equal(calls, 1);
  view.dispose();
});
