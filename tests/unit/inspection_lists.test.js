import test from "node:test";
import assert from "node:assert/strict";
import { activateInspectionPanel, bindInspectionLists, openInspectionPage } from "../../src/ui/inspection_lists.js";

function fixture() {
  const container = {};
  const failures = [];
  const status = { textContent: "" };
  const ctx = { container, failures, status, rows: [{ pin: "A", net: "a" }], max: 3 };
  ctx.select = (identity = "single@1", group = "pin-signals") => {
    const header = { dataset: { selectionIdentity: identity }, querySelector: () => status };
    const elements = { "[data-inspector-summary]": header };
    container.querySelector = selector => elements[selector];
    const views = {};
    for (const tab of ["connections", "attributes"]) {
      const events = {};
      const host = {
        set innerHTML(text) { this.firstChild = text; },
        replaceChildren() { this.firstChild = null; },
        querySelectorAll: () => [list]
      };
      const list = {
        dataset: { inspectionList: group },
        closest: selector => selector.includes("[data-object-") ? panel : host,
        querySelector: () => ({ dataset: { currentPage: String(view.page) } }),
        querySelectorAll: () => []
      };
      const panel = {
        querySelector: () => host, querySelectorAll: () => host.firstChild ? [list] : [],
        addEventListener(name, fn) { events[name] = fn; }, contains: () => true
      };
      elements["[data-object-" + tab + "]"] = panel;
      const view = views[tab] = { list, host, panel, page: 1,
        click(page) {
          const button = { dataset: { inspectionPageGroup: group, inspectionPage: String(page - 1) } };
          events.click({ target: { closest: s => s.includes("-page-group") ? button : null } });
        },
        toggle(open) {
          events.toggle({ target: { open, matches: () => true, dataset: { connectionBitDetails: "0" },
            querySelector: () => null } });
        }
      };
    }
    const show = (tab, pages, expanded) => {
      if (ctx.error) throw ctx.error;
      views[tab].page = Math.min(ctx.max, (pages[group] || 0) + 1);
      views[tab].expanded = [...expanded.keys()];
      return "table";
    };
    bindInspectionLists(container, { pins: show, connectionAt: i => ctx.rows[i],
      render: (list, group, tab, pages, expanded) => show(tab, pages, expanded),
      onFailure(details) { failures.push(details); throw new Error("log sink"); }
    });
    return views;
  };
  return ctx;
}

test("paging preserves the previous list, deduplicates until recovery and leaves command errors to the remote boundary", () => {
  const f = fixture();
  const view = f.select().connections;
  f.error = new Error("failed page", { cause: new Error("bad target") });
  view.click(2);
  view.click(2);
  assert.equal(view.page, 1);
  assert.match(f.status.textContent, /Could not/);
  assert.deepEqual(f.failures, [{ operation: "netlist.inspector.list", code: "netlist.inspector-list-unavailable",
    error: f.error, tab: "connections", group: "pin-signals", outcome: "selection retained" }]);
  assert.throws(() => openInspectionPage(view.list, 2), e => e === f.error);
  assert.equal(f.failures.length, 1);
  f.error = null;
  view.click(2);
  assert.equal(view.page, 2);
  assert.equal(f.status.textContent, "");
  f.error = Object.assign(new Error(), { name: "AbortError" });
  view.click(3);
  assert.equal(f.failures.length, 1);
  assert.equal(f.status.textContent, "");
  f.error = new Error("new failure");
  view.click(3);
  assert.equal(f.failures.length, 2);
  view.panel.hidden = true;
  assert.throws(() => openInspectionPage(view.list, 2), { code: "UNAVAILABLE" });
});

test("only the active tab mounts pins, restores its own clamped page and resets on revision change", () => {
  const f = fixture();
  const { connections, attributes } = f.select();
  assert.ok(connections.host.firstChild);
  assert.ok(!attributes.host.firstChild);
  connections.click(3);
  activateInspectionPanel(f.container, "attributes");
  assert.ok(!connections.host.firstChild);
  assert.ok(attributes.host.firstChild);
  assert.equal(attributes.page, 1);
  attributes.click(2);
  activateInspectionPanel(f.container, "connections");
  assert.equal(connections.page, 3);
  f.max = 2;
  assert.equal(f.select().connections.page, 2);
  f.max = 4;
  assert.equal(f.select().connections.page, 2);
  assert.equal(f.select("single@2").connections.page, 1);
});

test("an index reused for another pin loses its peer page and open disclosure", () => {
  const f = fixture();
  const select = () => f.select("compare:right", "peers:0").connections;
  const first = select();
  first.click(2);
  first.toggle(true);
  const same = select();
  assert.equal(same.page, 2);
  assert.deepEqual(same.expanded, [0]);
  f.rows[0] = { pin: "B", net: "b" };
  const updated = select();
  assert.equal(updated.page, 1);
  assert.deepEqual(updated.expanded, []);
});
