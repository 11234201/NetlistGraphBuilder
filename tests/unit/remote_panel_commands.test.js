import assert from "node:assert/strict";
import test from "node:test";
import { createPanelCommands } from "../../src/app/remote_panel_commands.js";
import { registerListProvider, registerDisclosureProvider } from "../../src/ui/list_registry.js";

function fixture() {
  const hosts = [], opened = [];
  function host(flags = {}) {
    const attributes = new Set();
    const element = { ...flags, attributes,
      setAttribute: name => attributes.add(name), removeAttribute: name => attributes.delete(name),
      closest(selector) {
        return this.hidden && selector.includes("[hidden]") || this.inert && selector.includes("[inert]") ||
          this.folded && selector.includes("details:not([open])") ? this : null;
      } };
    hosts.push(element);
    return element;
  }
  function list(ref, { page = 1, pages = 3, ...flags } = {}) {
    const element = host(flags);
    const unregister = registerListProvider(element, () => [{
      ref, page, pages, openPage(number) { page = number; opened.push([element, number]); }
    }]);
    return Object.assign(element, { unregister });
  }
  const document = {
    getElementById: id => ["searchResults", "navigatorPanel", "inspectorPanel"].includes(id)
      ? { querySelectorAll: () => [] } : null,
    querySelectorAll(selector) {
      if (selector === "details") return [];
      assert.ok(["[data-disclosure-provider]", "[data-list-provider]"].includes(selector), selector);
      return hosts.filter(h => h.attributes.has(selector.slice(1, -1)));
    }
  };
  const execute = createPanelCommands({ document, context: () => ({ mode: "Single" }),
    runPathCommand: job => ["path", ...job.args] });
  return { host, list, execute, opened, controls: () => execute({ name: "ui controls", args: [] }),
    page: (ref, number) => execute({ name: "ui page", args: [ref, String(number)] }) };
}

test("ui controls and ui page resolve the visible list on every tab switch", () => {
  const { controls, page, opened, list } = fixture();
  const connections = list("pin-signals", { page: 2 });
  const attributes = list("pin-signals", { hidden: true, pages: 2 });
  list("pin-signals", { folded: true });
  assert.deepEqual(controls(), [{ ref: "pin-signals", command: "ui page", page: 2, pages: 3 }]);
  assert.deepEqual(page("pin-signals", 3), { list: "pin-signals", page: 3 });
  assert.equal(controls()[0].page, 3);
  connections.hidden = true;
  attributes.hidden = false;
  assert.deepEqual(controls(), [{ ref: "pin-signals", command: "ui page", page: 1, pages: 2 }]);
  for (const invalid of [-1, 0, 3, 1.5, "invalid"]) {
    assert.throws(() => page("pin-signals", invalid), { code: "PAGE_OUT_OF_RANGE" });
  }
  page("pin-signals", 2);
  assert.deepEqual(opened, [[connections, 3], [attributes, 2]]);
  attributes.unregister();
  assert.throws(() => page("pin-signals", 1), { code: "UNAVAILABLE" });
  assert.deepEqual(controls(), []);
});

test("folded, inert, unregistered and single-page groups are unavailable", () => {
  const { controls, page, opened, list } = fixture();
  list("connection-bits:12", { folded: true });
  list("peers:12", { inert: true });
  list("inspector", { pages: 1 });
  list("navigator").unregister();
  assert.deepEqual(controls(), []);
  for (const ref of ["connection-bits:12", "peers:12", "inspector", "navigator"]) {
    assert.throws(() => page(ref, 2), { code: "UNAVAILABLE" });
  }
  assert.deepEqual(opened, []);
});

test("replacement keeps the current owner, including off-screen disclosure targets", () => {
  const { controls, page, execute, list } = fixture();
  const element = list("old");
  let open = false, number = 1;
  registerListProvider(element, () => open ? [{ ref: "inspector", page: number, pages: 3, openPage: n => { number = n; } }] : []);
  registerDisclosureProvider(element, () => [{ ref: "aigCiFields", open, setOpen: value => { open = value; } }]);
  element.unregister();
  assert.equal(controls()[0].open, false);
  assert.throws(() => page("inspector", 2), { code: "UNAVAILABLE" });
  execute({ name: "ui disclosure", args: ["aigCiFields", "open"] });
  assert.deepEqual(page("inspector", 3), { list: "inspector", page: 3 });
  assert.equal(number, 3);
  assert.deepEqual(controls().map(x => x.ref), ["aigCiFields", "inspector"]);
  element.inert = true;
  assert.deepEqual(controls(), []);
});

test("structure panels use their list owners and Path keeps its separate reader", () => {
  const { page, opened, list } = fixture();
  const results = list("analysis-results"), blocks = list("analysis-related-block");
  page("analysis-results", 2);
  page("analysis-related-block", 3);
  for (const ref of ["path-search", "path-report"]) assert.deepEqual(page(ref, 2), ["path", ref, "2"]);
  assert.deepEqual(opened, [[results, 2], [blocks, 3]]);
});
