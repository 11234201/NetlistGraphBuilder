import test from "node:test";
import assert from "node:assert/strict";
import { bindInspectionLists } from "../../src/ui/inspection_lists.js";
import { updateInspectionPanel, openInspectionPage } from "../../src/ui/inspection_paging.js";

function fixture() {
  const container = {};
  const failures = [];
  const status = { textContent: "" };
  const ctx = { container, failures, status, rows: [{ pin: "A", net: "a" }], max: 3 };
  ctx.select = (identity = "single@1", group = "pin-signals") => {
    const header = { dataset: { selectionIdentity: identity }, querySelector: () => status };
    const elements = { "[data-inspector-summary]": header };
    container.querySelector = selector => elements[selector];
    if (identity !== ctx.identity) {
      ctx.identity = identity;
      ctx.state = {};
    }
    const views = {};
    for (const tab of ["connections", "attributes"]) {
      const events = {};
      const list = {
        dataset: { inspectionList: group },
        hasChildNodes() { return Boolean(this.firstChild); },
        set innerHTML(text) { this.firstChild = text; },
        replaceChildren() { this.firstChild = null; },
        closest: selector => selector === "details" ? null : panel,
        querySelector: () => ({ dataset: { currentPage: String(view.page) } }),
        querySelectorAll: () => []
      };
      const panel = {
        querySelector: () => null, querySelectorAll: selector => selector === "[data-deferred-list]" || list.firstChild ? [list] : [],
        addEventListener(name, fn) { events[name] = fn; }, contains: () => true
      };
      elements["[data-object-" + tab + "]"] = panel;
      const view = views[tab] = { list, panel, page: 1,
        click(page) {
          const button = { closest: () => list, dataset: { inspectionPageGroup: group, inspectionPage: String(page - 1) } };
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
    bindInspectionLists(container, { totals: { [group]: ctx.max * 100 }, connectionAt: i => ctx.rows[i],
      render: (list, group, tab, pages, expanded) => { list.innerHTML = show(tab, pages, expanded); },
      onFailure(details) { failures.push(details); throw new Error("log sink"); }
    });
    ctx.activate = active => {
      for (const [tab, view] of Object.entries(views)) {
        view.panel.hidden = tab !== active;
        updateInspectionPanel(view.panel, ctx.state[tab] ??= {});
      }
    };
    ctx.activate("connections");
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
  assert.ok(connections.list.firstChild);
  assert.ok(!attributes.list.firstChild);
  connections.click(3);
  f.activate("attributes");
  assert.ok(!connections.list.firstChild);
  assert.ok(attributes.list.firstChild);
  assert.equal(attributes.page, 1);
  attributes.click(2);
  f.activate("connections");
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
