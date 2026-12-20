import assert from "node:assert/strict";
import test from "node:test";
import { instance } from "../../vendor/graphviz/viz.js";
import { createModuleWorker } from "../helpers/module_worker.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigQuery } from "../../src/domains/aig/aig_query.js";
import { projectAigDot } from "../../src/domains/aig/aig_projection.js";
import { createAigScene } from "../../src/domains/aig/aig_scene.js";
import { analyzeAigStructure, getAigStructureDetail } from "../../src/domains/aig/structure_analysis.js";
import { createAigStructureRuntime } from "../../src/domains/aig/structure_runtime.js";
import { graphvizJsonToGeometry } from "../../src/layout/graphviz_geometry.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { renderAigInspector } from "../../src/ui/aig_panels.js";

const entry = new URL("../../src/domains/aig/structure_worker.js", import.meta.url);
const workerFactory = () => createModuleWorker(entry);

test("structure worker initialization is independent of CI payload, preserving slots, phase and detail", async t => {
  const text = ".model probe\n.inputs a b\n.outputs x y\n.names a b x\n01 1\n10 1\n.names a a y\n10 1\n.end";
  const messages = [];
  const runtimeFor = (model, policy) => {
    const service = createAigStructureRuntime(model, { policy, workerFactory() {
      const worker = workerFactory(), post = worker.postMessage;
      worker.postMessage = value => {
        if (value.type === "initialize") messages.push(structuredClone(value));
        post(value);
      };
      return worker;
    } });
    t.after(() => service.dispose());
    return service;
  };
  for (const note of ["", "long-note-" + "x".repeat(1048576)]) {
    const document = importAigSource(text, { levelFile: { name: "meta.csv", text: "ci,newCiLv,note\na,1," + note } });
    const { model, analysis } = document;
    const service = runtimeFor(model);
    const data = await service.run();
    assert.deepEqual(data, analyzeAigStructure(model));
    assert.ok(data.blocks.results.length);
    const [pair] = data.reconvergence.results;
    assert.deepEqual(await service.detail(pair), getAigStructureDetail(model, pair));
    const sent = messages.at(-1).model;
    assert.equal(sent.edges.length, model.edges.length);
    assert.equal(new Set(sent.edges.map(e => e.id)).size, model.edges.length);
    assert.ok(sent.edges.some(e => e.inverted));
    assert.deepEqual(Object.keys(sent.nodes[0]).sort(), ["id", "kind", "level"]);
    if (note) {
      const query = createAigQuery(model, analysis);
      const selectedId = model.nodes.find(n => n.ciInputData).id;
      assert.match(renderAigInspector({ document, query }, { selectedId, tab: "analysis" }), /long-note-/);
      const limited = runtimeFor(model, { blockWork: 1 });
      const controller = new AbortController();
      const pending = limited.run({ signal: controller.signal });
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      assert.deepEqual(await limited.run(), analyzeAigStructure(model, { blockWork: 1 }));
    }
  }
  assert.ok(messages.length >= 4);
  for (const message of messages) assert.deepEqual(message, messages[0]);
});

test("an invalid topology reports its original worker initialization failure", async t => {
  const service = createAigStructureRuntime({ nodes: [], edges: [{ id: "bad", source: "a", target: "b" }] }, { workerFactory });
  t.after(() => service.dispose());
  await assert.rejects(service.run(), error => error.name === "TypeError" && error.stack.includes("createOrderedStructureIndex"));
});

test("high-fanout accessible names read a folded driver's aliases only once per scene", async () => {
  const names = Array.from({ length: 128 }, (_, i) => "out" + i);
  const text = [".model aliases", ".inputs bus_010", ".outputs " + names.join(" "),
    ...names.map((name, i) => ".names bus_010 " + name + "\n" + (i % 2) + " 1"), ".end"].join("\n");
  const { model, analysis } = importAigSource(text);
  const viz = await instance();
  const geometry = graphvizJsonToGeometry(viz.renderJSON(projectAigDot(model)));
  let reads = 0;
  const [driver, ...others] = model.nodes;
  const sourceRefs = driver.sourceRefs.map(ref => ({ ...ref, get alias() { reads++; return ref.alias; } }));
  const scene = createAigScene({ ...model, nodes: [{ ...driver, sourceRefs }, ...others] }, analysis, geometry);
  assert.equal(reads, 0);
  for (let i = 0; i < names.length; i += 8) {
    for (const edge of scene.readEdges(i, i + 8)) {
      assert.match(edge.attributes["aria-description"], /pi: bus_010 .* to po: out/);
      assert.match(edge.attributes["aria-label"], /slot 0, (positive|inverted)/);
    }
  }
  assert.equal(reads, sourceRefs.length);
  const svg = renderSvgScene(scene);
  assert.equal(svg.match(/aria-description="pi: bus_010/g).length, names.length);
  assert.equal(svg.match(/slot 0, inverted/g).length, names.length / 2);
  assert.equal(svg, renderSvgScene(createAigScene(model, analysis, geometry)));
});
