import assert from "node:assert/strict";
import test from "node:test";
import { updateTraversalScope } from "../../src/ui/netlist_traversal_scope.js";

function fixture() {
  let writes = 0, text = "";
  const table = {
    targets: [],
    createCaption() {
      writes++;
      return this.caption = {
        get textContent() { return text; },
        set textContent(value) { writes++; text = value; }
      };
    },
    querySelectorAll(selector) {
      assert.equal(selector, "[data-selection-target-id]");
      return this.targets;
    }
  };
  const container = { querySelector: selector => selector === ".traversal-table" ? table : null };
  function target(id, moduleName) {
    const separator = { dataset: {} };
    const link = {
      dataset: { selectionTargetId: id, selectionTargetModule: moduleName },
      nextElementSibling: separator,
      ownerDocument: { createElement: () => ({ dataset: {} }) },
      after(hint) {
        writes++;
        this.nextElementSibling = hint;
        hint.remove = () => { writes++; this.nextElementSibling = separator; };
      }
    };
    table.targets.push(link);
    return link;
  }
  return { container, table, target, writes: () => writes };
}

test("Traversal labels the full-module count, current page and projected bus neighbors without changing links", () => {
  const { container, table, target, writes } = fixture();
  const visible = target("cell:gate"), hidden = target('cell:escaped/"<&'), projected = target("input:x[0]");
  const graph = { view: { mode: "focused" }, busProjection: { displayNodeIds: { "input:x[0]": "bus:x" } } };
  const ids = new Set(["cell:gate", "bus:x"]);
  let reads = 0;
  const options = { visibleNodes(value) { assert.equal(value, graph); reads++; return ids; } };
  updateTraversalScope(container, graph, options);
  assert.equal(reads, 1);
  assert.match(table.caption.textContent, /Full module.*exclude starting nodes.*shortest-path distance in hops/);
  assert.equal(visible.nextElementSibling.textContent, undefined);
  assert.equal(projected.nextElementSibling.textContent, undefined);
  assert.equal(hidden.nextElementSibling.textContent.trim(), "(Outside view)");
  assert.equal(hidden.dataset.selectionTargetId, 'cell:escaped/"<&');
  const initial = writes();
  updateTraversalScope(container, graph, options);
  assert.equal(writes(), initial, "observer delivery must not cause another mutation");
  table.targets = [];
  const next = target("cell:other");
  updateTraversalScope(container, graph, options);
  assert.equal(next.nextElementSibling.textContent.trim(), "(Outside view)");
  updateTraversalScope(container, { view: { mode: "whole" } });
  assert.equal(next.nextElementSibling.textContent, undefined);
});

test("Traversal uses the displayed graph for hubs and avoids comparing Provider-local IDs to display IDs", () => {
  const { container, table, target } = fixture();
  const local = target("cell:a", "child");
  const path = { path: {}, view: { mode: "whole" } };
  const unavailable = () => assert.fail("no comparable targets");
  updateTraversalScope(container, path, { visibleNodes: unavailable });
  assert.equal(local.nextElementSibling.textContent, undefined);
  const real = target("cell:other");
  updateTraversalScope(container, path, { visibleNodes: () => new Set() });
  assert.match(real.nextElementSibling.textContent, /Outside view/);
  updateTraversalScope(container, path, { kind: "hub", visibleNodes: unavailable });
  assert.match(table.caption.textContent, /Displayed graph/);
  assert.equal(real.nextElementSibling.textContent, undefined);
  updateTraversalScope({ querySelector: () => null }, path, { visibleNodes: unavailable });
});
