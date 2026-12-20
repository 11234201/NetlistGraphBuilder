// Run with node tools/benchmark_aig_interaction.mjs. Import and first-time
// index construction are outside the measured region. This measures model and
// presenter work; the browser suite measures actual SVG and DOM operations.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createRemoteAigNavigation } from "../src/app/remote_aig_navigation.js";
import { importAigSource } from "../src/domains/aig/aig_import.js";
import { aigSearchWindow, buildAigSearchIndex, createAigQuery } from "../src/domains/aig/aig_query.js";
import { queryAigView } from "../src/domains/aig/aig_view_query.js";
import { aigPathIndex } from "../src/domains/aig/show_path.js";
import { renderAigNavigator } from "../src/ui/aig_panels.js";

async function measure(name, run, expected) {
  const samples = [];
  for (let i = 0; i < 13; i++) {
    const start = performance.now();
    const result = await run(i);
    if (i >= 2) samples.push(performance.now() - start);
    assert.deepEqual(result, expected, name);
  }
  const medianMs = samples.sort((a, b) => a - b)[5];
  console.log(JSON.stringify({ name, medianMs: Number(medianMs.toFixed(3)), result: expected }));
}

function load(count, allOutputs, inputs) {
  const ids = Array.from({ length: count }, (_, i) => "y" + i);
  const text = [".model stress", ".inputs a b", ".outputs " + (allOutputs ? ids.join(" ") : ids[0]),
    ...ids.map((id, i) => {
      const pins = inputs(i);
      return ".names " + pins.join(" ") + " " + id + "\n" + "1".repeat(pins.length) + " 1";
    }), ".end"].join("\n");
  const document = importAigSource(text);
  return { document, searchIndex: buildAigSearchIndex(document.model),
    query: createAigQuery(document.model, document.analysis) };
}

async function connections() {
  const { searchIndex, query } = load(40000, false, () => ["a", "b"]);
  const input = searchIndex.find(row => row.label === "a").id;
  const run = createRemoteAigNavigation({ navigation: { object: query.getObject, connections: query.connections } });
  await measure("fanout-page-390", async () => {
    const page = await run({ name: "inspect connections", args: [input],
      opts: { group: "outgoing", "page-number": 390 } }, {});
    return [page.items.length, page.total];
  }, [100, 40000]);
  const terms = ["y391", "y3910", "y39103", "y39103", "y39103"];
  await measure("refine-search", () => terms.map(term => aigSearchWindow(searchIndex, term).length), [111, 11, 1, 1, 1]);
  await measure("repeat-word", () => aigSearchWindow(searchIndex, "y ".repeat(600)).length, 40001);
}

async function focus() {
  const { document, query } = load(16000, true, () => ["a", "b"]);
  aigPathIndex(document.model);
  for (const path of [false, true]) {
    await measure(path ? "two-node-path" : "two-node-focus", i => {
      const id = "po" + (i % 8);
      const session = path ? { showPath: { enabled: true, starts: [query.incomingEdges(id)[0].source], ends: [id] } }
        : { viewMode: "focused", rootNodeIds: [id], faninDepth: 1, fanoutDepth: 1 };
      const view = queryAigView({ model: document }, session);
      return [view.visibleNodeIds.size, view.visibleEdgeIds.size];
    }, [2, 1]);
  }
}

async function objects() {
  const w = load(30000, true, i => [i % 1000 ? "y" + (i - 1) : "a", "b"]);
  await measure("objects-change-sort", i => {
    const lists = [];
    renderAigNavigator(w, { lists, tab: "objects", type: "all", query: "y12345", sort: i % 2 ? "depth" : "fanout" });
    return lists[0].count;
  }, 2);
}

async function aliases() {
  const { searchIndex } = load(40000, false, () => ["a"]);
  await measure("partial-alias", () => aigSearchWindow(searchIndex, "y").at(0).label, "y0");
  await measure("exact-alias", () => aigSearchWindow(searchIndex, "y39999").at(0).label, "y39999");
}

await connections();
await focus();
await objects();
await aliases();
