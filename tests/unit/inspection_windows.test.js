import test from "node:test";
import assert from "node:assert/strict";
import { describeAttributeContent } from "../../src/ui/attributesPanel.js";
import { renderObjectDetails } from "../../src/ui/objectDetailsPanel.js";
import { childLists, inspectionMatches, inspectionRowKey, pageChildren } from "../../src/ui/inspection_model.js";

function targets(n, kind = "node") {
  return Array.from({ length: n }, (_, i) => Object.freeze({
    kind, id: "cell:" + i, label: "Load" + i + ".A", occurrencePath: ["top", "u"],
    terminalId: "A{" + i + "}", terminalLabel: "D" + i
  }));
}

test("unmounted targets retain their source page, directed slot and original row through filtering", () => {
  const peers = targets(21);
  const rows = Array.from({ length: 206 }, (_, i) => ({ direction: "output", pin: "P" + i, net: "n_" + i }));
  rows[204] = Object.freeze({ ...rows[204], peerTargets: peers,
    bitDetails: [{ terminalId: "P204{0}", net: "data[0]", peerTargets: peers }], netTargets: targets(21, "net") });
  const table = { rows: Object.freeze(rows), ref: "pin-signals" };
  const names = items => items.map(item => item.ref);
  assert.deepEqual(names(pageChildren(table, 1)), []);
  assert.deepEqual(names(pageChildren(table, 3)), ["nets:204", "peers:204", "connection-bits:204"]);
  const selected = inspectionMatches(rows, " LOAD20   top/u a{20}    DATA[0] ");
  assert.deepEqual(selected, [204]);
  const filtered = pageChildren(table, 1, selected);
  assert.deepEqual(names(filtered), names(pageChildren(table, 3)));
  assert.deepEqual(names(pageChildren(filtered[2], 1)), ["bit-peers:204:0"]);
  assert.deepEqual(filtered.map(item => item.pageSize), [20, 20, 100]);
  assert.equal(inspectionMatches(rows, ""), null);
  assert.deepEqual(inspectionMatches(rows, "no-match"), []);
  assert.notEqual(inspectionRowKey(rows[204], 204), inspectionRowKey({ ...rows[204], pin: "P205" }, 204));
  assert.notEqual(inspectionRowKey(peers[0], 0), inspectionRowKey({ ...peers[0], terminalId: "A{1}" }, 0));
});

test("Traversal, adapter and expression children use their owning identity, not an ordinal in a rendered window", () => {
  const row = { pin: "9", netTargets: targets(21, "net"), peerTargets: targets(25), immediateTargets: targets(20) };
  const children = (ref, offset = 0) => childLists({ ref, offset, rows: [row] }, 0).map(child => child.ref);
  assert.deepEqual(children("bus-mapping"), ["bus-nets:9", "bus-peers:9"]);
  assert.deepEqual(children("traversal"), ["traversal:0"]);
  assert.deepEqual(children("expression-drivers", 106), ["nets:106", "peers:106"]);
  assert.deepEqual(pageChildren({ ref: "traversal", rows: [row] }, 1), []);
});

test("long tables mount as empty hosts with shared row builders and no legacy pagination in the workbench", () => {
  const cells = Array.from({ length: 206 }, (_, index) => Object.freeze({
    pin: "P" + index, name: "sig<" + index + ">", width: 3, direction: "output"
  }));
  const tables = new Map();
  const html = renderObjectDetails({ kind: "cell", summary: [], pinSignals: cells,
    connections: cells, attributes: cells.map(row => ({ key: row.name, value: row.pin })) },
    { tables, deferLists: true });
  assert.doesNotMatch(html, /P0|sig&lt;|data-inspection-page|Previous|Next/);
  const pins = tables.get("connections/pin-signals");
  const attr = tables.get("attributes/pin-signals");
  assert.equal(pins.rows, attr.rows);
  assert.equal(pins.rows.length, 206);
  assert.match(pins.renderRow(100), /P100.*[\s\S]*sig&lt;100&gt;/);
  assert.match(attr.renderRow(101), /P101/);
  assert.match(tables.get("attributes/attributes:object").renderRow(205), /sig&lt;205&gt;/);
});

test("group order and conflicting keys do not drift across scrolling windows", () => {
  const attributes = Array.from({ length: 205 }, (_, i) => ({ key: i % 204 ? "k" + i : "same",
    category: i % 2 ? "odd" : "even", value: String(i) }));
  const [{ table }] = describeAttributeContent({ kind: "net", attributes }).blocks;
  assert.match(table.renderRow(0), /Multiple values/);
  assert.match(table.renderRow(202), /Multiple values/);
  assert.deepEqual([98, 99, 100, 101, 102].map(i => Number(table.renderRow(i)
    .match(/data-attribute-index="(\d+)"/)[1])), [97, 99, 100, 102, 104]);
  assert.equal(table.textAt(101).includes("k102"), true);
  assert.equal(new Set(attributes.map((_, i) => table.keyAt(i))).size, 205);
});
