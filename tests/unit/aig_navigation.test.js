import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createObjectNavigation } from "../../src/application/object_navigation.js";
import { aigNavigationNames, aigNavigationTarget } from "../../src/domains/aig/navigation.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigQuery } from "../../src/domains/aig/aig_query.js";
import { queryAigView } from "../../src/domains/aig/aig_view_query.js";

const sample = readFileSync(new URL("../../examples/aig_mapped_names.blif", import.meta.url), "utf8");

test("source, mapping and canonical identity remain independent including repeated labels", () => {
  const { model } = importAigSource(sample.replace("demo/input_a", "n1"));
  assert.deepEqual(aigNavigationNames(model, "n1", "sourceId"), ["n2"]);
  assert.deepEqual(aigNavigationNames(model, "n1", "mappedName"), ["n1"]);
  assert.deepEqual(aigNavigationNames(model, "n0", "mappedName"), []);
  assert.deepEqual(aigNavigationNames(model, "demo/input_b", "sourceId"), []);
  assert.deepEqual(aigNavigationNames(model, "demo/parity", "mappedName").sort(), ["n6", "po1"]);
  const inputs = Array.from({ length: 150 }, (_, i) => "input" + i + "_42");
  const wide = importAigSource([".model m", ".inputs " + inputs.join(" "), ".outputs y", ".names input0_42 y", "1 1", ".end"].join("\n"));
  assert.equal(aigNavigationNames(wide.model, "42").length, inputs.length);
  for (const id of inputs) assert.equal(aigNavigationNames(wide.model, id, "sourceId").length, 1);
});

test("object navigation validates the committed view, original scope and latest selection", async () => {
  const imported = importAigSource(sample);
  const document = { documentId: "A", model: imported };
  const sourceQuery = createAigQuery(imported.model, imported.analysis);
  function workspace(sessionId, options) {
    const display = queryAigView(document, options);
    return { document, sessionId, query: sourceQuery, ...display,
      positionedNodes: new Map(display.model.nodes.map(n => [n.id, n])),
      displayQuery: createAigQuery(display.model, display.analysis) };
  }
  const driver = imported.model.provenance.find(ref => ref.id === "n2").nodeId;
  const index = workspace("deferred", { viewMode: "search-first" });
  const path = workspace("path", { showPath: { enabled: true, starts: ["n1"], ends: ["po0"] } });
  const focused = workspace("focused", { viewMode: "focused", rootNodeIds: ["po1"] });
  let active = path, selectedId = "n1", expansion;
  const requests = [];
  const navigate = createObjectNavigation({
    readWorkspace: () => active, selectedId: () => selectedId, describe: aigNavigationTarget,
    activate(id) { selectedId = id; requests.push(id); },
    expand() { return expansion.promise; }
  });
  assert.equal(navigate(driver).status, "located");
  assert.equal(navigate("po1").code, "OUTSIDE_PATH");
  assert.deepEqual(requests, [driver]);
  const edge = path.analysisModel.edges[0];
  assert.equal(navigate(edge.id).status, "located");
  const start = () => { active = index; expansion = Promise.withResolvers(); return navigate("po1"); };
  let next = start();
  active = focused; selectedId = "po1"; expansion.resolve(focused);
  assert.equal((await next).status, "located");
  next = start(); expansion.resolve(null);
  assert.equal((await next).status, "cancelled");
  next = start(); active = { ...focused, document: { documentId: "B" } }; expansion.resolve(active);
  assert.equal((await next).status, "superseded");
  next = start(); active = focused; selectedId = driver; expansion.resolve(focused);
  assert.equal((await next).status, "superseded");
  next = start(); const error = new Error("layout failure"); expansion.reject(error);
  await assert.rejects(next, value => value === error);
});
