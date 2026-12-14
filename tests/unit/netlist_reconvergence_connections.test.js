import test from "node:test";
import assert from "node:assert/strict";
import { renderReconvergenceConnections } from "../../src/ui/netlist_reconvergence_connections.js";

const result = { paths: [{ edgeIds: ["a", "internal", "b"] }, { edgeIds: ["c", "d"] }] };
const ordered = ["b", "d", "a", "c"];
const retry = '<button data-recon-action="retry-detail">Retry detail</button>';
function render({ edgeIds = ordered, reasons = [], ...state } = {}, options = {}) {
  const wire = { id: "shared", label: "bus", net: "bus" };
  const displayEdges = new Map([...ordered, "extra"].map(id => [id, wire]));
  return renderReconvergenceConnections({
    scope: { displayEdges, unrouted: new Set(["bus"]) }, result, retry, expanded: false,
    state: { status: "complete", detailStatus: "complete", detail: { edgeIds, reasons }, ...state },
    renderPage: () => assert.fail("unavailable or collapsed rows should not render"), ...options
  });
}

test("the collapsed union counts only displayable edges and offers expansion even with no extra edges", () => {
  const html = render({ edgeIds: [...ordered, "internal", "hidden"] });
  assert.match(html, /Connections between endpoints<\/h4><p role="status">complete · 4 edges · 0 additional/);
  assert.match(html, /data-recon-action="toggle-union" aria-expanded="false">Show all connections/);
});

test("a union of internal edges has no expandable rows", () => {
  const html = render({ edgeIds: ["internal"] }, { result: { paths: [{ edgeIds: ["internal"] }] }, expanded: true });
  assert.match(html, /complete · 0 edges · 0 additional/);
  assert.doesNotMatch(html, /toggle-union/);
});

test("expanded connections retain the full analysis order, including same-name pins and unrouted wires", () => {
  const edgeIds = Object.freeze(["extra", "b", "internal", "d", "a", "c"]);
  const html = render({ edgeIds }, {
    expanded: true, renderPage(ids) {
      assert.deepEqual(ids, ["extra", ...ordered]);
      return "<div>bus &amp; pin (not routed)</div>";
    }
  });
  assert.match(html, /5 edges · 1 additional/);
  assert.match(html, /aria-expanded="true">Hide all connections/);
  assert.ok(html.endsWith("<div>bus &amp; pin (not routed)</div>"));
});

test("partial coverage reports only known edges and escapes the reason", () => {
  const html = render({ detailStatus: "partial", reasons: ["work-limit", "<cut>"] });
  assert.match(html, /partial · 4 edges found · work-limit, &lt;cut&gt;/);
  assert.doesNotMatch(html, /0 additional/);
  assert.match(render({ detailStatus: "partial", edgeIds: [...ordered, "extra"] }), /5 edges found · 1 additional found/);
  const limited = render({ status: "partial" });
  assert.match(limited, /4 edges found · partial analysis/);
  assert.doesNotMatch(limited, /0 additional/);
});

test("pending, cancelled and failed detail hide stale rows and offer retry only on failure", () => {
  for (const detailStatus of ["idle", "running", "cancelled", "error"]) {
    const html = render({ detailStatus, detailError: "<failed & retry>" }, { expanded: true });
    assert.ok(html.includes('role="status">' + detailStatus));
    assert.doesNotMatch(html, /edges|additional|toggle-union|<failed/);
    assert.equal(html.includes(retry), detailStatus === "error");
    assert.equal(html.includes("&lt;failed &amp; retry&gt;"), detailStatus === "error");
  }
});
