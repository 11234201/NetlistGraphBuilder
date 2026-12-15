import assert from "node:assert/strict";
import test from "node:test";
import { mountObjectDetails, openInspectionPage, renderObjectDetails, INSPECTION_ROW_PAGE_SIZE, INSPECTION_TARGET_PAGE_SIZE } from "../../src/ui/objectDetailsPanel.js";
import { mountModuleAttributes } from "../../src/ui/attributesPanel.js";
import { renderTimingPanel } from "../../src/ui/timingPanel.js";
import { renderAdjustPanel } from "../../src/ui/adjustPanel.js";

function connection(index) {
  return { pin: `pin-${index}`, direction: "input", net: `n${index}`, netTarget: { kind: "net", name: `n${index}` },
    peerTargets: [{ kind: "node", id: `cell:u${index}`, label: `u${index}.Y` }] };
}

test("inspector paginates long connections without truncating the source inspection", () => {
  const inspection = { kind: "cell", summary: [["Kind", "cell"], ["Label", "u"]],
    connections: Object.freeze(Array.from({ length: 205 }, (_, index) => Object.freeze(connection(index)))) };
  const first = renderObjectDetails(inspection);
  assert.equal((first.match(/<tr>/g) || []).length, INSPECTION_ROW_PAGE_SIZE + 1);
  assert.match(first, /data-selection-target-id="cell:u99"/);
  assert.doesNotMatch(first, /data-selection-target-id="cell:u100"/);
  assert.match(first, /data-inspection-snapshot="connections" data-current-page="1"/);
  assert.doesNotMatch(first, /data-inspection-page-group|>Previous<|>Next</);
  const last = renderObjectDetails(inspection, { pages: { connections: 2 } });
  assert.match(last, /data-selection-target-id="cell:u204"/);
  assert.doesNotMatch(last, /data-selection-target-id="cell:u199"/);
  assert.match(last, /201–205 of 205/);
  assert.equal(inspection.connections.length, 205);
});

test("a single high-fanout pin and traversal list also have bounded target pages", () => {
  const targets = Object.freeze(Array.from({ length: 30 }, (_, index) => ({ kind: "node", id: `cell:peer${index}`, label: `peer${index}` })));
  const inspection = { kind: "cell", summary: [["Label", "u"]],
    connections: [{ pin: "Y", direction: "output", net: "n", peerTargets: targets }],
    traversal: [{ label: "Fanout", immediate: targets.map((target) => target.label), immediateTargets: targets, transitiveCount: 30, maxDepth: 1 }] };
  const first = renderObjectDetails(inspection);
  assert.equal((first.match(/data-selection-target-id=/g) || []).length, INSPECTION_TARGET_PAGE_SIZE * 2);
  assert.doesNotMatch(first, /data-selection-target-id="cell:peer20"/);
  const later = renderObjectDetails(inspection, { pages: { "peers:0": 1, "traversal:0": 1 } });
  assert.match(later, /data-selection-target-id="cell:peer29"/);
  assert.doesNotMatch(later, /data-selection-target-id="cell:peer19"/);
  assert.equal(targets.length, 30);
});

test("folded outputs keep every alias and escaped endpoint accessible in independent groups", () => {
  const netTargets = Array.from({ length: 21 }, (_, index) => ({ kind: "net", name: "alias" + index }));
  const row = { ...connection(0), netTargets,
    peerTargets: [{ kind: "node", id: "cell:u", terminalId: 'Y"><script>', signalRange: { signalId: "<&>", left: 0, right: 0 } }] };
  const inspection = { kind: "cell", summary: [], connections: [row] };
  const html = renderObjectDetails(inspection);
  assert.match(html, /data-inspection-snapshot="nets:0"/);
  assert.doesNotMatch(html, /alias20|<script>|<&>/);
  assert.match(html, /data-selection-target-terminal="Y&quot;&gt;&lt;script&gt;"/);
  const list = { dataset: { inspectionList: "nets:0" }, closest: () => panel, querySelectorAll: () => [] };
  const panel = { querySelector() {}, addEventListener() {}, querySelectorAll: () => [list] };
  mountObjectDetails({ querySelector: key => key === "[data-object-connections]" ? panel : null }, inspection);
  openInspectionPage(list, 2);
  assert.match(list.innerHTML, /data-selection-target-name="alias20"/);
  assert.doesNotMatch(list.innerHTML, /alias19/);
});

test("Split pin net links use bounded pages and keep every alias branch reachable", () => {
  const targets = Object.freeze(Array.from({ length: 25 }, (_, index) =>
    ({ kind: "net", name: `n[${index}]`, label: `n[${index}]` })));
  const inspection = { kind: "wiring", summary: [["Label", "Split"]],
    busMapping: { kind: "split", rows: [{ pin: "4", bits: "[0]", direction: "output", net: "n[0]",
      netTarget: targets[0], netTargets: targets }] } };
  const initial = renderObjectDetails(inspection);
  assert.equal((initial.match(/data-selection-target-name=/g) || []).length, INSPECTION_TARGET_PAGE_SIZE);
  assert.doesNotMatch(initial, /data-selection-target-name="n\[20\]"/);
  assert.match(initial, /data-inspection-snapshot="bus-nets:4" data-current-page="1"/);

  const panel = { querySelector() {}, addEventListener() {}, contains() { return true; },
    querySelectorAll() { return [list]; } };
  const list = { dataset: { inspectionList: "bus-nets:4" }, innerHTML: "", closest: () => panel,
    querySelectorAll: () => [] };
  mountObjectDetails({ querySelector: selector => selector === "[data-object-connections]" ? panel : null }, inspection);
  openInspectionPage(list, 2);
  assert.match(list.innerHTML, /data-selection-target-name="n\[20\]"/);
  assert.match(list.innerHTML, /data-selection-target-name="n\[24\]"/);
  assert.doesNotMatch(list.innerHTML, /data-selection-target-name="n\[19\]"/);
  assert.equal(targets.length, 25);
});

test("Split mapping pages include non-interactive outside ranges and unused pins among live links", () => {
  const rows = [
    { pin: "in", direction: "input", bits: "[104:0]" },
    ...Array.from({ length: INSPECTION_ROW_PAGE_SIZE - 1 }, (_, index) =>
      ({ pin: null, direction: "output", bits: `[${104 - index}]`, status: "outside-view" })),
    { pin: null, direction: "output", bits: "[5:2]<test>", status: "outside-view" },
    { pin: "1", direction: "output", bits: "[1]", status: "unused" },
    { pin: "2", direction: "output", bits: "[0]", netTarget: { kind: "net", name: "a[0]" },
      peerTarget: { kind: "node", id: "cell:v", label: "v.A" } }
  ];
  const inspection = { kind: "wiring", summary: [["Label", "Split"]], busMapping: { kind: "split", rows } };
  const first = renderObjectDetails(inspection);
  assert.match(first, /data-inspection-snapshot="bus-mapping" data-current-page="1"/);
  assert.doesNotMatch(first, /data-selection-target-|Unused/);
  const next = renderObjectDetails(inspection, { pages: { "bus-mapping": 1 } });
  assert.match(next, /101–103 of 103/);
  assert.match(next, /\[5:2\]&lt;test&gt;/);
  assert.doesNotMatch(next, /<test>|data-bus-mapping-pin=""/);
  const [outside, unused, connected] = next.match(/<tbody>([\s\S]*?)<\/tbody>/)[1].split("</tr>");
  assert.match(outside, /Outside view/);
  assert.doesNotMatch(outside, /data-bus-mapping-pin|<button/);
  assert.match(unused, /data-bus-mapping-pin="1"[\s\S]*Unused/);
  assert.doesNotMatch(unused, /<button/);
  assert.match(connected, /data-selection-target-name="a\[0\]"/);
  assert.match(connected, /data-selection-target-id="cell:v"/);
});

test("inspector exposes full escaped display and canonical names with selection scope", () => {
  const canonicalName = 'top/instance/<img src=x onerror="bad">';
  const html = renderObjectDetails({ kind: "cell", summary: [["Label", "Shown name"], ["Inference", "library"]], connections: [] }, {
    canonicalName, label: "Shown name", scope: "B · Compare · module", identity: JSON.stringify(["right", canonicalName])
  });
  assert.match(html, /data-inspector-summary/);
  assert.match(html, /data-selection-identity=/);
  assert.match(html, /data-inspector-copy="top\/instance\/&lt;img/);
  assert.match(html, /Canonical name/);
  assert.match(html, /B · Compare · module/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /data-inspector-section="connections"/);
});

test("net summary does not repeat an unbounded load-name list above paginated connections", () => {
  const inspection = { kind: "net", summary: [["Name", "clk"], ["Loads", "unbounded raw load list"], ["Driver", "u0.Y"]],
    connections: [{ ...connection(0), pin: "driver" }, { ...connection(1), pin: "load" }] };
  const html = renderObjectDetails(inspection);
  assert.doesNotMatch(html, /unbounded raw load list/);
  assert.match(html, /Connections<\/dt><dd><code>2<\/code>/);
  assert.match(html, /data-selection-target-id="cell:u1"/);
});

test("connection summaries render collapsed and keep exact links in a lazy paginated bit mapping", () => {
  const net = 'bus<&> [100:0]';
  const bitDetails = Object.freeze(Array.from({ length: 101 }, (_, index) => connection(index)));
  const aggregate = { pin: "load", direction: "input", net, peers: "wide<&>.A[100:0]", bitDetails };
  const inspection = { kind: "net", summary: [["Name", net], ["Loads", "raw loads"]],
    connections: [{ ...connection(999), pin: "load" }],
    connectionSummaries: Object.freeze([aggregate, ...Array.from({ length: 100 }, (_, index) => connection(index + 200))]) };
  const initial = renderObjectDetails(inspection);
  assert.match(initial, /<tr data-connection-summary="0">/);
  assert.match(initial, /<details class="connection-bit-mapping" data-connection-bit-details="0">/);
  assert.match(initial, /aria-label="Bit mapping for bus&lt;&amp;&gt; \[100:0\] to [^"]+"/);
  assert.match(initial, /wide&lt;&amp;&gt;\.A\[100:0\]/);
  assert.doesNotMatch(initial, /data-selection-target-name="n(?:0|999)"/);

  const handlers = new Map();
  const panel = { querySelector() {}, addEventListener(type, handler) { handlers.set(type, handler); }, contains() { return true; },
    querySelectorAll() { return [connections, bits]; } };
  const bits = { dataset: { inspectionList: "connection-bits:0" }, innerHTML: "", closest: () => panel,
    hasChildNodes() { return Boolean(this.innerHTML); }, querySelectorAll: () => [] };
  const disclosure = { dataset: { connectionBitDetails: "0" }, open: true,
    matches: selector => selector === "[data-connection-bit-details]", querySelector: () => bits };
  const connections = { dataset: { inspectionList: "connections" }, parentElement: {}, closest: () => panel,
    querySelectorAll: () => [disclosure] };
  mountObjectDetails({ querySelector: selector => selector === "[data-object-connections]" ? panel : null }, inspection);

  handlers.get("toggle")({ target: disclosure });
  assert.match(bits.innerHTML, /data-selection-target-name="n0"/);
  assert.match(bits.innerHTML, /data-selection-target-id="cell:u99"/);
  assert.doesNotMatch(bits.innerHTML, /data-selection-target-id="cell:u100"/);
  openInspectionPage(bits, 2);
  assert.match(bits.innerHTML, /data-selection-target-id="cell:u100"/);
  assert.doesNotMatch(bits.innerHTML, /data-selection-target-id="cell:u99"/);

  openInspectionPage(connections, 2);
  assert.doesNotMatch(connections.parentElement.outerHTML, /data-connection-bit-details/);
  openInspectionPage(connections, 1);
  assert.match(connections.parentElement.outerHTML, /data-connection-bit-details="0" open/);
  assert.match(connections.parentElement.outerHTML, /data-selection-target-id="cell:u100"/);

  disclosure.open = false;
  handlers.get("toggle")({ target: disclosure });
  assert.equal(bits.innerHTML, "");
  assert.equal(bitDetails.length, 101);
});

test("timing and instance editing remain scoped sections with their existing controls", () => {
  const node = { kind: "cell", label: "u0", width: 80, height: 40, ref: { pins: [] },
    timing: { worstPin: "Y", worstSlack: -0.1, pins: { Y: { pin: "Y", at: 1, rt: 0.9, slack: -0.1 } } } };
  const timing = renderTimingPanel(node, [{ pin: "Y", metric: "slack" }]);
  assert.match(timing, /data-inspector-section="timing"/);
  assert.match(timing, /class="timing-table-wrap"/);
  assert.match(timing, /data-timing-pin="Y" data-timing-metric="slack" checked/);
  assert.match(timing, /id="resetTimingBadgeButton"/);
  assert.match(renderAdjustPanel(node, true), /data-inspector-section="adjust"/);
  assert.equal(renderAdjustPanel(node, false), "");
});

test("inspector splits Connections, Attributes (including hinst module attributes), and Analysis tabs and renders module attributes on left", () => {
  const html = renderObjectDetails({
    kind: "cell",
    summary: [["Kind", "cell"], ["Label", "u_tc"], ["Cell type", "tc"]],
    attributes: [{ category: "attr", key: "line_no", value: "12" }, { category: "design_constraint", key: "dont_touch", value: "false" }],
    referencedModuleName: "tc",
    moduleAttributes: [{ category: "param", key: "OUTW", value: "256" }],
    definitionRows: [["Inference", "module"]],
    connections: [{ pin: "A", direction: "input", net: "n", peerTargets: [] }],
    traversal: [{ label: "Fanin", immediate: ["a"], immediateTargets: [{ kind: "node", id: "input:a", label: "a" }], transitiveCount: 1, maxDepth: 1 }]
  });

  assert.match(html, /data-inspector-section="connections"/);
  assert.match(html, /data-inspector-section="attributes"/);
  assert.match(html, /data-inspector-section="analysis"/);
  const connIndex = html.indexOf('data-inspector-section="connections"');
  const attrIndex = html.indexOf('data-inspector-section="attributes"');
  const analysisIndex = html.indexOf('data-inspector-section="analysis"');
  assert.ok(connIndex < attrIndex && attrIndex < analysisIndex);
  assert.ok(!html.slice(connIndex, attrIndex).includes("Traversal"), "Traversal belongs in Analysis tab, not Connections");
  assert.match(html.slice(attrIndex, analysisIndex), /Instance attributes/);
  assert.match(html.slice(attrIndex, analysisIndex), /Module attributes/);
  assert.match(html.slice(attrIndex, analysisIndex), /OUTW/);

  const leftSummary = {};
  mountModuleAttributes(leftSummary, {
    compareActive: false,
    currentModule: { name: "tc", attributes: [{ category: "param", key: "OUTW", value: "256" }] }
  });
  assert.match(leftSummary.innerHTML, /Module attributes/);
  assert.match(leftSummary.innerHTML, /OUTW/);
});
