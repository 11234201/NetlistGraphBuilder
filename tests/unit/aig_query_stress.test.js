import assert from "node:assert/strict";
import test from "node:test";
import { detectQuickInputKind } from "../../src/app/quickInput.js";
import { createRemoteAigNavigation } from "../../src/app/remote_aig_navigation.js";
import { analyzeAig } from "../../src/domains/aig/aig_analysis.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { queryAigView } from "../../src/domains/aig/aig_view_query.js";
import { aigSearchWindow, buildAigSearchIndex, createAigQuery, searchAigIndex } from "../../src/domains/aig/aig_query.js";
import { createListScan } from "../../src/ui/list_filter.js";

test("global search narrows complete results in original order and never reuses a truncated page", () => {
  const source = ".model t\n.inputs aa1 aa a aa2 b\n.outputs b\n.end";
  const index = buildAigSearchIndex(importAigSource(source).model);
  let reads = new Set();
  const tracked = Object.freeze(index.map(entry => Object.freeze({
    ...entry, get text() { reads.add(entry.id); return entry.text; }
  })));
  const ids = rows => Array.from({ length: rows.length }, (_, i) => rows.at(i).id);
  const fresh = term => ids(aigSearchWindow([...index], term));
  const first = aigSearchWindow(tracked, "a");
  const second = aigSearchWindow(tracked, "aa");
  reads.clear();
  const third = aigSearchWindow(tracked, "AA1");
  assert.equal(reads.size, second.length);
  assert.deepEqual(ids(third), fresh("aa1"));
  assert.deepEqual(ids(second), fresh("aa"));
  assert.deepEqual(ids(first), fresh("a"));
  assert.deepEqual(ids(aigSearchWindow(tracked, "a", 1)), fresh("a").slice(0, 1));
  for (const term of ["aa2", "aa", "a", "b", "a a", "nothing", "nothing else", "a"]) {
    assert.deepEqual(ids(aigSearchWindow(tracked, term)), fresh(term));
  }
  assert.deepEqual(ids(aigSearchWindow(tracked, "a ".repeat(600))), fresh("a a"));
  assert.deepEqual(ids(aigSearchWindow(tracked, "")), index.map(n => n.id));
});

test("Show Path requires explicit enablement before a view reads its projected IDs", () => {
  const model = importAigSource(".model t\n.inputs a\n.outputs a\n.end");
  const showPath = { enabled: "false", starts: ["n1"] };
  assert.equal(queryAigView({ model }, { showPath }), model);
  assert.equal(queryAigView({ model }, { showPath, viewMode: "search-first" }).searchFirst, true);
});

test("partial hits on a folded PI read only the first matching alias, while exact evidence stays complete", () => {
  const aliases = Array.from({ length: 4000 }, (_, i) => ({ id: "alias" + i, label: "label" + i, alias: true }));
  aliases[3999].label = "LABEL1";
  const index = buildAigSearchIndex({ nodes: [{ id: "n1", kind: "pi", label: "a", sourceRefs: aliases }] });
  let visits = 0;
  const sourceRefs = new Proxy(aliases, {
    get(target, key) {
      if (typeof key === "string" && /^\d+$/.test(key)) visits++;
      return target[key];
    }
  });
  const [hit] = searchAigIndex([{ ...index[0], sourceRefs }], "ali");
  assert.equal(hit.bindings[0], aliases[0]);
  assert.equal(visits, 1);
  assert.deepEqual(searchAigIndex(index, "label1")[0].bindings, [aliases[1], aliases[3999]]);
  assert.equal(searchAigIndex(index, "alias3999")[0].bindings[0], aliases[3999]);
});

test("connection commands resolve only requested IDs, including a page crossing the fanin/fanout boundary", async () => {
  const loads = Array.from({ length: 3200 }, (_, i) => ".names x b y" + i + "\n11 1");
  const { model, analysis } = importAigSource([".model t", ".inputs a b", ".outputs y0",
    ".names a b x", "11 1", ...loads, ".end"].join("\n"));
  const query = createAigQuery(model, analysis);
  const id = model.nodes.find(n => n.sourceRefs[0].id === "x").id;
  const incoming = analysis.incoming[id], outgoing = analysis.outgoing[id];
  let objects = 0, neighbors = 0;
  const run = createRemoteAigNavigation({ navigation: {
    object(key) { objects++; return query.getObject(key); },
    connections(key, options) {
      neighbors++;
      assert.equal(options.idsOnly, true);
      return query.connections(key, options);
    },
    analysis: () => assert.fail("unrequested analysis")
  } });
  const inspect = (action, opts, arg = id) => run({ name: "inspect " + action, args: [arg], opts }, {});
  assert.equal((await inspect("show", { tab: "summary" })).summary.id, id);
  assert.equal(neighbors, 0);
  assert.deepEqual((await inspect("show", { tab: "connections" })).connections, { incoming: 2, outgoing: 3200 });
  for (const [group, page, all] of [
    ["connections", 1, incoming.concat(outgoing)], ["connections", 33, incoming.concat(outgoing)],
    ["incoming", 1, incoming], ["outgoing", 31, outgoing], ["outgoing", 34, outgoing]
  ]) {
    objects = 0;
    const result = await inspect("connections", { group, "page-number": page });
    assert.equal(result.total, all.length);
    assert.equal(objects, result.items.length + 1);
    assert.deepEqual(result.items.map(e => e.id), all.slice((page - 1) * 100, page * 100));
  }
  const edge = query.getObject(incoming[1]);
  const endpoints = await inspect("connections", {}, { nodeId: id, slot: edge.slot });
  assert.deepEqual(endpoints.items.map(n => n.id), [edge.source, edge.target]);
  await assert.rejects(inspect("connections", { group: "__proto__" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(inspect("connections", { "page-number": -1 }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(inspect("connections", {}, { nodeId: "__proto__", slot: 0 }), { code: "OBJECT_NOT_FOUND" });
});

test("a shared gate on tied critical paths preserves only tight input slots, even in reverse node order", () => {
  const source = ".model t\n.inputs a b\n.outputs p q short\n.names a b h\n11 1\n.names a h p\n11 1\n.names h h q\n11 1\n.names a short\n1 1\n.end";
  const { model } = importAigSource(source, { levelFile: { name: "t.level", text: "b 1000000" } });
  const reversed = { nodes: [...model.nodes].reverse(), edges: [...model.edges].reverse() };
  const result = analyzeAig(reversed);
  const byId = new Map(model.nodes.map(n => [n.id, n]));
  const critical = n => !["a", "short"].includes(n.sourceRefs[0].id);
  assert.equal(result.depth, 1000002);
  assert.deepEqual(result.criticalNodes, reversed.nodes.filter(critical).map(n => n.id));
  assert.deepEqual(result.criticalEdges, reversed.edges.filter(e => critical(byId.get(e.source))).map(e => e.id));
  assert.equal(result.criticalEdges.length, 6);
});

test("pasted numeric fields retain decimal syntax and list filters treat repeated words as one condition", () => {
  for (const n of ["-1.2", "12.", "+.3", "1.e-3"]) assert.equal(detectQuickInputKind("x " + n + " 3"), "timing");
  assert.throws(() => detectQuickInputKind("x " + "9".repeat(40000) + "x"), /not recognized/);
  const scan = createListScan({ count: 3, query: "a ".repeat(600) + "b", textAt: i => ["a", "b a", "b"][i] });
  assert.ok(scan.advance());
  assert.deepEqual(scan.matches, [1]);
});
