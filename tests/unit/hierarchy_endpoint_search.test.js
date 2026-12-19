import assert from "node:assert/strict";
import test from "node:test";
import { createCrossHierarchyEndpointPicker } from "../../src/app/cross_hierarchy_path_workspace.js";
import { createPathLookupRuntime } from "../../src/app/show_path_lookup.js";
import { SHOW_PATH_POLICY } from "../../src/contracts/show_path.js";
import { DEFAULT_MODULE_HIERARCHY_LIMITS } from "../../src/domains/netlist/module_hierarchy.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { findPathEndpoints, resolvePathEndpoint, resolveTimingPath } from "../../src/search/path_endpoint_search.js";
import { createPathSearch } from "../../src/ui/show_path_search.js";
import { createModuleWorker } from "../helpers/module_worker.js";

const instanceLimit = DEFAULT_MODULE_HIERARCHY_LIMITS.maximumNodes;
const leaf = { name: "leaf", cells: [{ instance: "gate", type: "BUF", pins: [{ pin: "Z" }] }] };
const design = { modules: [leaf, { name: "top", cells: Array.from({ length: instanceLimit },
  (_, i) => ({ instance: "u" + i, type: "leaf" })) }] };
const picker = source => createCrossHierarchyEndpointPicker(source, "doc", "top");
const query = term => ({ kind: "find", term, acrossHierarchy: true, page: 0 });
const terminal = i => "top/u" + i + "/gate/Z";

test("a rooted lookup and STA can resolve the child omitted by the hierarchy browser", () => {
  const hierarchy = picker(design);
  for (const i of [instanceLimit - 2, instanceLimit - 1]) {
    const label = terminal(i);
    const rows = findPathEndpoints({ hierarchy }, query(label));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].label, label);
    assert.equal(rows.coverage, undefined);
    const timing = resolveTimingPath(hierarchy, { starts: [label], ends: [] });
    assert.equal(timing.starts[0], rows[0].key);
    assert.deepEqual(JSON.parse(rows[0].key)[2], ["u" + i]);
  }
  assert.deepEqual(findPathEndpoints({ hierarchy }, query(terminal(instanceLimit))), []);
  assert.throws(() => resolveTimingPath(hierarchy, { starts: [terminal(instanceLimit)], ends: [] }),
    { code: "ENDPOINT_NOT_FOUND" });
  assert.equal(findPathEndpoints({ hierarchy }, query("top/u1999/ga")).length, 2);
});

test("the exact walk preserves slash segments and selects definitions from the same source", () => {
  const parsed = parseVerilog(String.raw`
    module top(); leaf \inst/one (); endmodule
    module leaf(); wire \a/b ; endmodule`);
  const [top, own] = parsed.modules;
  const hierarchy = picker({ modules: [{ ...top, sourceFile: "right.v" },
    { ...own, sourceFile: "right.v", originalName: "leaf", name: "leaf_right" }, { ...leaf, sourceFile: "left.v" }] });
  const key = hierarchy.resolve("top/inst/one/a/b");
  assert.deepEqual(JSON.parse(key), ["hierarchy-endpoint", "leaf_right", ["inst/one"], "net", "a/b", null]);
  assert.equal(hierarchy.resolve("top/inst/one/gate/Z"), null);
});

test("interactive endpoint search exposes three meanings while unattended lookup rejects ambiguity", () => {
  const hierarchy = picker(parseVerilog(`
    module top(input [0:3] a); leaf u1(.a(a)); endmodule
    module leaf(input [0:3] a); endmodule`));
  const label = "top/u1/a";
  const rows = findPathEndpoints({ hierarchy }, query(label));
  assert.deepEqual(rows.map(row => [row.kind, row.owner, row.direction]), [
    ["pin", "top", "input"], ["port", "top/u1", "input"], ["net", "top/u1", "input"]
  ]);
  assert.equal(new Set(rows.map(row => row.key)).size, 3);
  for (const row of rows) {
    assert.equal(hierarchy.resolve(row.key), row.key);
    assert.equal(hierarchy.label(row.key), label);
  }
  assert.throws(() => resolveTimingPath(hierarchy, { starts: [label], ends: [] }), { code: "show-path.ambiguous-endpoint" });
  assert.throws(() => resolvePathEndpoint({ hierarchy }, label), { code: "show-path.ambiguous-endpoint" });
  assert.equal(findPathEndpoints({ hierarchy }, query(label + "[1:3]")).length, 1);
  assert.equal(findPathEndpoints({ hierarchy }, query("top/a")).length, 1);
});

test("a slash in an instance name cannot shadow an equally named nested path", () => {
  const hierarchy = picker({ modules: [leaf, { name: "top", cells: [{ instance: "u/v", type: "leaf" },
    { instance: "u", type: "mid" }] }, { name: "mid", cells: [{ instance: "v", type: "leaf" }] }] });
  const label = "top/u/v/gate/Z";
  assert.throws(() => hierarchy.resolve(label), { code: "show-path.ambiguous-endpoint" });
  const matches = findPathEndpoints({ hierarchy }, query(label));
  assert.deepEqual(matches.map(row => JSON.parse(row.key)[2]), [["u/v"], ["u", "v"]]);
  assert.notEqual(matches[0].owner, matches[1].owner);
});

test("depth and object budget exhaustion are not empty or definitive negative results", () => {
  const depth = DEFAULT_MODULE_HIERARCHY_LIMITS.maximumDepth;
  const modules = Array.from({ length: depth + 2 }, (_, i) => ({
    name: i ? "m" + i : "top", nets: [{ name: "q" }], cells: [{ instance: "u", type: "m" + (i + 1) }]
  }));
  const hierarchy = picker({ modules });
  assert.ok(hierarchy.resolve("top/" + "u/".repeat(depth) + "q"));
  const beyond = "top/" + "u/".repeat(depth + 1) + "q";
  assert.throws(() => hierarchy.resolve(beyond), { code: "show-path.budget" });
  const limited = findPathEndpoints({ hierarchy }, query(beyond));
  assert.equal(limited.coverage.reason, "depth");
  assert.equal(limited.coverage.limit, depth);
  const huge = picker({ modules: [{ name: "top", nets: Array(SHOW_PATH_POLICY.maximumObjects).fill({ name: "unused" }),
    cells: [{ instance: "later", type: "BUF" }] }] });
  const exhausted = findPathEndpoints({ hierarchy: huge }, query("later"));
  assert.equal(exhausted.coverage.reason, "objects");
  assert.equal(exhausted.coverage.examined, SHOW_PATH_POLICY.maximumObjects);
  assert.throws(() => huge.resolve("top/later"), { code: "show-path.budget" });
});

test("Worker and command pages retain incomplete coverage without a retry loop or stale warning", async t => {
  const script = new URL("../../src/app/show_path_worker.js", import.meta.url);
  const runtime = createPathLookupRuntime(() => createModuleWorker(script));
  t.after(() => runtime.release());
  const owner = { scope: "doc:A", design, documentId: "doc", rootModuleName: "top", graph: {} };
  owner.lookup = (query, options) => runtime.request(owner, query, options);
  const warnings = [];
  let stream;
  const search = createPathSearch({ context: () => owner, getDraft: () => ({ acrossHierarchy: true }),
    fail: assert.fail, partial: (...args) => warnings.push(args), display: value => { stream = value; } });
  const result = await search.searchAt("missing", 1);
  assert.deepEqual(result.entries, []);
  assert.equal(result.partial, true);
  assert.equal(result.coverage.reason, "instances");
  assert.equal(result.coverage.occurrences, instanceLimit);
  assert.equal(stream.partial, true);
  assert.equal(stream.retryable, false);
  assert.match(stream.status, /Partial.*instance.*full path/i);
  assert.equal(warnings.length, 1);
  await assert.rejects(search.searchAt("missing", 2), { code: "show-path.budget" });
  const page = await search.searchAt("/gate/Z", Math.ceil((instanceLimit - 1) / SHOW_PATH_POLICY.pageSize));
  assert.equal(page.partial, true);
  assert.equal(page.more, false);
  assert.equal(page.entries.at(-1).label, terminal(instanceLimit - 2));
  assert.equal(warnings.length, 2);
  search.refresh("other missing", true);
  search.clear();
  await owner.lookup(query(terminal(instanceLimit - 1)));
  assert.equal(warnings.length, 2);
});
