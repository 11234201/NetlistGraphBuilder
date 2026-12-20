import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildModuleHierarchy, findModuleOccurrences } from "../../src/domains/netlist/module_hierarchy.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { filterModuleHierarchy, renderModuleHierarchyPanel } from "../../src/ui/module_hierarchy_panel.js";

const module = (name, cells = [], displayName = name) => ({ name, displayName, cells });
const instance = (name, type) => ({ instance: name, instanceDisplayName: name, type });

test("module hierarchy resolves cells once per definition, including truncated and recursive paths", () => {
  for (const count of [1, 100, 2000]) {
    let reads = 0;
    const cells = Array.from({length:100}, (_, i) => ({instance:"c" + i, get type() { reads++; return "BUF"; }}));
    const roots = buildModuleHierarchy({modules:[
      module("top", Array.from({length:count}, (_, i) => instance("u" + i, "leaf"))),
      module("leaf", [...cells, instance("child", "nested")]),
      module("nested", [instance("self", "nested")])
    ]});
    assert.equal(reads, cells.length);
    assert.equal(roots.truncated, count === 2000);
    assert.equal(roots[0].children[0].children[0].children[0].cycle, true);
  }
});

test("module hierarchy preserves repeated instances and identifies top modules", () => {
  const roots = buildModuleHierarchy({ modules: [
    module("leaf"),
    module("mid", [instance("u0", "leaf"), instance("u1", "leaf")]),
    module("top", [instance("core", "mid")])
  ] });
  assert.equal(roots.length, 1);
  assert.equal(roots[0].moduleName, "top");
  assert.deepEqual(roots[0].children[0].children.map((node) => node.instanceName), ["u0", "u1"]);
});

test("module hierarchy gives repeated nested instance paths distinct identities", () => {
  const roots = buildModuleHierarchy({ modules: [
    module("leaf"),
    module("mid", [instance("u_leaf", "leaf")]),
    module("top", [instance("u_mid0", "mid"), instance("u_mid1", "mid")])
  ] });
  const leafIds = roots[0].children.map((child) => child.children[0].id);
  assert.equal(new Set(leafIds).size, 2);
  assert.match(leafIds[0], /u_mid0:mid\/u_leaf:leaf$/);
  assert.match(leafIds[1], /u_mid1:mid\/u_leaf:leaf$/);
  assert.deepEqual(roots[0].children[0].occurrencePath, ["top", "u_mid0:mid"]);
  assert.deepEqual(roots[0].children[0].canonicalOccurrencePath, ["u_mid0"]);
  assert.deepEqual(roots[0].children[0].children[0].occurrencePath, ["top", "u_mid0:mid", "u_leaf:leaf"]);
  assert.deepEqual(roots[0].children[0].children[0].canonicalOccurrencePath, ["u_mid0", "u_leaf"]);
});

test("module hierarchy exposes stable occurrence candidates for ambiguous definitions", () => {
  const roots = buildModuleHierarchy({ modules: [
    module("leaf"),
    module("top", [instance("u0", "leaf"), instance("u1", "leaf")])
  ] });
  assert.deepEqual(findModuleOccurrences(roots, "leaf").map((item) => item.occurrencePath), [["u0"], ["u1"]]);
});

test("module hierarchy marks only the matching occurrence as current", () => {
  const roots = buildModuleHierarchy({ modules: [
    module("leaf"),
    module("top", [instance("u0", "leaf"), instance("u1", "leaf")])
  ] });
  assert.doesNotMatch(renderModuleHierarchyPanel(roots, "leaf"), /aria-current/);
  assert.equal((renderModuleHierarchyPanel(roots, "top").match(/aria-current/g) || []).length, 1);
  const html = renderModuleHierarchyPanel(roots, "leaf", {
    currentOccurrenceContext: { rootModuleName: "top", occurrencePath: ["u1"] }
  });
  assert.equal((html.match(/aria-current="page"/g) || []).length, 1);
  assert.match(html, /title="top \/ u1"[^>]*aria-current="page"/);
  assert.doesNotMatch(html, /title="top \/ u0"[^>]*aria-current="page"/);
});

test("module hierarchy bounds recursive definitions and escapes rendered labels", () => {
  const roots = buildModuleHierarchy({ modules: [module("loop", [instance("<self>", "loop")], "<loop>")] });
  assert.equal(roots[0].children[0].cycle, true);
  const html = renderModuleHierarchyPanel(roots, "loop");
  assert.match(html, /aria-current="page"/);
  assert.match(html, /&lt;self&gt; : &lt;loop&gt;/);
  assert.doesNotMatch(html, /<self>/);
});

test("module hierarchy bounds repeated expansion and reports truncation", () => {
  const roots = buildModuleHierarchy({ modules: [
    module("leaf"),
    module("top", Array.from({ length: 10 }, (_, index) => instance(`u${index}`, "leaf")))
  ] }, { maximumNodes: 3 });
  assert.equal(roots[0].children.length, 2);
  assert.equal(roots.truncated, true);
  assert.equal(roots[0].truncated, true);
  assert.match(renderModuleHierarchyPanel(roots, "top"), /More instances omitted/);
});

test("filtered hierarchy reports incomplete coverage even when no visible node matches", () => {
  const design = {modules:[module("top",[instance("a","child"), instance("b","child")]), module("child")]};
  for (const maximumNodes of [2, 3]) {
    for (const query of ["missing","a"]) {
      const filtered = filterModuleHierarchy(buildModuleHierarchy(design,{maximumNodes}), query);
      const html = renderModuleHierarchyPanel(filtered, null, {query});
      assert.equal(html.includes("listed instances"), maximumNodes === 2);
      assert.equal(html.includes("data-hierarchy-search"), maximumNodes === 2);
    }
  }
});

test("module hierarchy filtering keeps matching occurrences and their ancestor path", () => {
  const roots = buildModuleHierarchy({ modules: [
    module("leaf"),
    module("mid", [instance("u_leaf0", "leaf"), instance("u_leaf1", "leaf")]),
    module("top", [instance("u_mid", "mid")])
  ] });
  const filtered = filterModuleHierarchy(roots, "u_leaf1");

  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].moduleName, "top");
  assert.equal(filtered[0].children[0].moduleName, "mid");
  assert.deepEqual(filtered[0].children[0].children.map((node) => node.instanceName), ["u_leaf1"]);
  assert.equal(roots[0].children[0].children.length, 2);
  assert.match(renderModuleHierarchyPanel(filterModuleHierarchy(roots, "missing"), null, {
    emptyMessage: "No matching module or instance"
  }), /No matching module or instance/);
});

test("module hierarchy demonstration fixture has repeated occurrences and one bounded recursive branch", async () => {
  const source = await readFile(new URL("../../examples/module_hierarchy_demo.v", import.meta.url), "utf8");
  const roots = buildModuleHierarchy(parseVerilog(source));
  const top = roots.find((node) => node.moduleName === "hierarchy_demo_top");
  const left = top.children.find((node) => node.instanceName === "u_compute_left");
  const right = top.children.find((node) => node.instanceName === "u_compute_right");
  const control = left.children.find((node) => node.instanceName === "u_control");
  const decode = control.children.find((node) => node.instanceName === "u_decode");
  const decodeLeaf = decode.children.find((node) => node.instanceName === "u_decode_leaf");
  const diagnostic = top.children.find((node) => node.instanceName === "u_diagnostic");
  const cycle = diagnostic.children.find((node) => node.instanceName === "u_cycle").children[0];

  assert.equal(roots.length, 1);
  assert.ok(top);
  assert.ok(decodeLeaf);
  assert.notEqual(left.id, right.id);
  assert.match(decodeLeaf.id, /u_compute_left:compute_cluster\/u_control:control_block\/u_decode:decode_stage\/u_decode_leaf:logic_leaf$/);
  assert.equal(cycle.instanceName, "u_self");
  assert.equal(cycle.cycle, true);
  assert.equal(cycle.children.length, 0);
});
