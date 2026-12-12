import assert from "node:assert/strict";
import test from "node:test";
import { netlistFeature } from "../../src/domains/netlist/netlist_feature.js";
import { renderPathReport } from "../../src/ui/show_path_report.js";

const document = netlistFeature.importSource({ kind: "text", name: "visibility.v", text:
  "module top(input a,b,output y,z); BUF p(.A(a),.Y(y)); BUF q(.A(b),.Y(z)); endmodule" });

function report(starts, ends, view = {}, sourceId = null) {
  const query = { enabled: true, starts, ends };
  const result = netlistFeature.queryView(document, { unitId: "top", mode: "whole", ...view, showPath: query },
    { transforms: { useFanoutHubs: false } });
  const path = result.path;
  const current = { query, path, boundaries: [], notes: [], index: () => netlistFeature.pathIndex(result.fullGraph),
    visible: (id) => result.visibleGraph.nodes.some((node) => node.id === id) };
  const rows = [...path.starts, ...path.ends];
  const html = renderPathReport({ current, section: "levels", rows, page: 0, count: rows.length, pageSize: 20,
    sourceLevels: sourceId ? { label: sourceId, values: path.fromStart(sourceId) } : null, button: () => "" });
  const badges = [...html.matchAll(/class="path-visibility">([^<]+)/g)].map((match) => match[1]);
  return { path, html, badges };
}

test("Whole no-path endpoints are excluded by the query, not by Focused", () => {
  const result = report(["input:a"], ["output:z"]);
  assert.equal(result.path.status, "no-path");
  assert.deepEqual(result.badges, ["not in path", "not in path"]);
  assert.equal((result.html.match(/class="path-reachability" data-connected="false">unreachable/g) || []).length, 2);
});

test("Whole mixed endpoints distinguish visible path members from excluded endpoints", () => {
  const result = report(["input:a"], ["output:y", "output:z"]);
  assert.equal(result.path.status, "complete");
  assert.deepEqual(result.badges, ["visible", "visible", "not in path"]);
});

test("Focused clipping remains separate from query membership", () => {
  const result = report(["input:a"], ["output:y", "output:z"], {
    mode: "focused", rootNodeIds: ["output:y"], faninDepth: 0, fanoutDepth: 0
  });
  assert.deepEqual(result.badges, ["outside Focused", "visible", "not in path"]);
});

test("distance from one start does not change the visibility of another path branch", () => {
  const result = report(["input:a", "input:b"], ["output:y", "output:z"], {}, "input:a");
  assert.deepEqual(result.badges, ["visible", "visible", "visible", "visible"]);
  assert.equal((result.html.match(/class="path-reachability" data-connected="false">unreachable/g) || []).length, 2);
});
