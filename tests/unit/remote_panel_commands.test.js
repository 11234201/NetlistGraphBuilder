import assert from "node:assert/strict";
import test from "node:test";
import { createPanelCommands } from "../../src/app/remote_panel_commands.js";

function pager(ref, { page = 1, pages = 3, hidden = false, folded = false, owner = ref } = {}) {
  const panel = { hidden };
  const button = { dataset: { inspectionPageGroup: ref } };
  const list = { dataset: { inspectionList: owner }, closest(selector) {
    if (selector === "[data-inspector-section]") return panel;
    if (selector === "details:not([open])") return folded ? {} : null;
    return null;
  } };
  return { panel, list, dataset: { currentPage: String(page), pageCount: String(pages) },
    querySelector: () => button,
    closest(selector) {
      if (selector === "[hidden],[inert]") return panel.hidden ? panel : null;
      if (selector === "[data-inspection-list]") return list;
      return null;
    } };
}

function fixture(pagers, services = {}) {
  const opened = [];
  const document = {
    getElementById: id => ["searchResults", "navigatorPanel", "inspectorPanel"].includes(id)
      ? { querySelectorAll: () => [] } : null,
    querySelectorAll(selector) {
      if (selector === "[data-page-count]") return pagers;
      if (["details", "[data-disclosure-provider]", "[data-list-provider]"].includes(selector)) return [];
      assert.fail("Unexpected document-wide lookup " + selector);
    }
  };
  const execute = createPanelCommands({ document, context: () => ({ mode: "Single" }),
    openPage: (list, page) => opened.push([list, page]), ...services });
  return { opened, controls: () => execute({ name: "ui controls", args: [] }),
    page: (ref, number) => execute({ name: "ui page", args: [ref, String(number)] }) };
}

test("ui controls and ui page resolve the visible pager and its own list on every tab switch", () => {
  const connections = pager("pin-signals", { page: 2, pages: 3 });
  const attributes = pager("pin-signals", { hidden: true, pages: 2 });
  const { controls, page, opened } = fixture([connections, attributes, pager("pin-signals", { folded: true })]);
  assert.deepEqual(controls(), [{ ref: "pin-signals", command: "ui page", page: 2, pages: 3 }]);
  assert.deepEqual(page("pin-signals", 3), { list: "pin-signals", page: 3 });
  connections.panel.hidden = true;
  attributes.panel.hidden = false;
  assert.deepEqual(controls(), [{ ref: "pin-signals", command: "ui page", page: 1, pages: 2 }]);
  assert.throws(() => page("pin-signals", 3), { code: "PAGE_OUT_OF_RANGE" });
  page("pin-signals", 2);
  assert.equal(opened[0][0], connections.list);
  assert.equal(opened[1][0], attributes.list);
  assert.deepEqual(opened.map(([, number]) => number), [3, 2]);
  attributes.panel.hidden = true;
  assert.throws(() => page("pin-signals", 1), { code: "UNAVAILABLE" });
  assert.deepEqual(controls(), []);
});

test("folded bit details and a mismatched outer list are not remote page controls", () => {
  const { controls, page, opened } = fixture([
    pager("connection-bits:12", { folded: true }), pager("peers:12", { owner: "connections" })
  ]);
  assert.deepEqual(controls(), []);
  for (const ref of ["connection-bits:12", "peers:12"]) {
    assert.throws(() => page(ref, 2), { code: "UNAVAILABLE" });
  }
  assert.deepEqual(opened, []);
});

test("AIG and structure pagers keep their dedicated command owners", () => {
  const aig = pager("ignored"), structure = pager("ignored");
  aig.querySelector = () => ({ dataset: { aigPageTarget: "aig-loads" } });
  structure.dataset.reconPage = "blocks";
  const { page, opened } = fixture([aig, structure], {
    domainWorkbench: { runInspectionCommand: ({ args }) => ["aig", ...args] },
    runNetlistAnalysisCommand: ({ args }) => ["analysis", ...args]
  });
  assert.deepEqual(page("aig-loads", 2), ["aig", "aig-loads", "2"]);
  assert.deepEqual(page("analysis-blocks", 3), ["analysis", "analysis-blocks", "3"]);
  assert.deepEqual(opened, []);
});
