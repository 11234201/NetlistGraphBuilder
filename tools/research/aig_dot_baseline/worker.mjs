import { parentPort, workerData } from "node:worker_threads";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { importAigSource } from "../../../src/domains/aig/aig_import.js";
import { queryAigView } from "../../../src/domains/aig/aig_view_query.js";
import { projectAigDot, AIG_DISPLAY_VERSION, AIG_FONT, AIG_GRAPHVIZ_POLICY } from "../../../src/domains/aig/aig_projection.js";
import { AIG_ABC_GRAPHVIZ_POLICY } from "../../../src/domains/aig/abc_projection.js";
import { normalizeAigPresentation } from "../../../src/domains/aig/aig_presentation.js";
import { graphvizJsonToGeometry } from "../../../src/layout/graphviz_geometry.js";
import { createAigScene } from "../../../src/domains/aig/aig_scene.js";
import { renderSvgScene } from "../../../src/render/svg_scene_renderer.js";
import { createStandaloneSvg } from "../../../src/render/svgExport.js";
import { instance } from "../../../src/platform/graphviz_vendor.js";
import { serializeWorkerError } from "../../../src/foundation/worker_error.js";
import { sanitizeLogDetails } from "../../../src/foundation/log_details.js";
import { readCaseInput } from "./corpus.mjs";
import { sha256, hashJson, verifyGeometry, verifyScene, summarizeGeometry, sampleSummary } from "./validation.mjs";

let sequence = 0;
function phase(name) { parentPort.postMessage({ type: "phase", phase: name, sequence: ++sequence }); }
const json = (name, value) => writeFile(join(workerData.output, name), JSON.stringify(value, null, 2) + "\n");

try {
  parentPort.postMessage({ type: "result", result: await capture(workerData) });
} catch (error) {
  parentPort.postMessage({ type: "failure", error: serializeWorkerError(error) });
}

async function capture(definition) {
  phase("prepare");
  const input = await readCaseInput(definition.root, definition);
  await writeFile(join(definition.output, `source.${definition.format === "blif" ? "blif" : "dot"}`), input.text);
  if (input.levelText) await writeFile(join(definition.output, "source.level"), input.levelText);
  const start = performance.now();
  const imported = importAigSource(input.text, { name: definition.path || `${definition.id}.blif`, format: definition.format,
    ...(input.levelText && { levelFile: { name: definition.levelPath, text: input.levelText } }) });
  const importAndAnalysisMs = performance.now() - start;
  let session = { viewMode: "whole" };
  if (definition.focus) {
    const candidates = imported.model.nodes.filter(node => node.kind === definition.focus.kind).sort((a, b) => a.id.localeCompare(b.id));
    assert.ok(candidates.length, "Focused corpus case must contain a root");
    session = { viewMode: "focused", rootNodeIds: [candidates[Math.floor(candidates.length / 2)].id],
      faninDepth: definition.focus.faninDepth, fanoutDepth: definition.focus.fanoutDepth };
  }
  const queryStart = performance.now();
  const view = queryAigView({ documentId: `baseline:${definition.id}`, model: imported }, session);
  const queryMs = performance.now() - queryStart;
  const model = view.model;
  const presentation = normalizeAigPresentation({ viewStyle: definition.viewStyle });
  const projectionStart = performance.now();
  const dot = projectAigDot(model, presentation);
  const projectionMs = performance.now() - projectionStart;
  const shuffled = { ...model, nodes: [...model.nodes].reverse(), edges: [...model.edges].reverse() };
  const permutedDot = projectAigDot(shuffled, presentation);
  assert.equal(permutedDot, dot, "Reversing model arrays must not change the production DOT request");
  const nodeLabels = new Map(model.nodes.map(node => [node.id, node.label]));
  const semantic = { nodes: model.nodes.map(({ id, kind, label, level }) => ({ id, kind, label, level })).sort((a, b) => a.id.localeCompare(b.id)),
    edges: model.edges.map(({ id, source, target, slot, inverted }) => ({ id, source, target, slot, inverted })).sort((a, b) => a.id.localeCompare(b.id)) };
  await json("model.json", model);
  await json("semantic.json", semantic);
  await json("request.json", { definition, session, presentation, displayVersion: AIG_DISPLAY_VERSION, font: AIG_FONT,
    policy: { ...AIG_GRAPHVIZ_POLICY, ...(definition.viewStyle === "abc" ? AIG_ABC_GRAPHVIZ_POLICY : {}) },
    inputSha256: sha256(input.text), levelSha256: input.levelText ? sha256(input.levelText) : null, dotSha256: sha256(dot) });
  await writeFile(join(definition.output, "input.dot"), dot);
  phase("initialize-wasm");
  const initializeStart = performance.now();
  const viz = await instance();
  const initializeMs = performance.now() - initializeStart;
  assert.equal(viz.graphvizVersion, definition.graphvizVersion, "Running Graphviz must match the pinned vendor version");
  const engineWarnings = [];
  function render(request, invocation) {
    const result = viz.render(request, { engine: "dot", format: "json" });
    if (result.status !== "success") throw new Error(result.errors.map(item => item.message).join("\n") || "Graphviz failed");
    if (result.errors.length) engineWarnings.push({ invocation, warnings: sanitizeLogDetails(result.errors.map(item => item.message)) });
    return JSON.parse(result.output);
  }
  const engineSamples = [], geometrySamples = [];
  let reference, rawReference;
  for (let i = 0; i <= definition.repeats; i++) {
    phase(i === 0 ? "layout-cold" : `layout-warm-${i}`);
    const engineStart = performance.now();
    const raw = render(dot, i === 0 ? "cold" : `warm-${i}`);
    engineSamples.push(performance.now() - engineStart);
    phase(i === 0 ? "geometry-cold" : `geometry-warm-${i}`);
    const geometryStart = performance.now();
    const geometry = graphvizJsonToGeometry(raw, { nodeLabels });
    geometrySamples.push(performance.now() - geometryStart);
    verifyGeometry(model, geometry, definition.viewStyle);
    if (i === 0) {
      reference = geometry; rawReference = raw;
      await json("graphviz.json", rawReference);
      await json("geometry.json", reference);
    } else assert.deepEqual(geometry, reference, "Repeated Graphviz geometry must be deterministic");
  }
  phase("layout-permuted");
  const permutationStart = performance.now();
  const permutedGeometry = graphvizJsonToGeometry(render(permutedDot, "permuted"), { nodeLabels });
  const permutationOracleMs = performance.now() - permutationStart;
  assert.deepEqual(permutedGeometry, reference, "Reversed arrays must produce identical geometry");
  phase("scene-export");
  const sceneStart = performance.now();
  const scene = createAigScene(model, view.analysis, reference, presentation);
  const sceneCreateMs = performance.now() - sceneStart;
  const sceneChecks = verifyScene(model, scene);
  const serializeStart = performance.now();
  const svg = createStandaloneSvg(renderSvgScene(scene));
  const sceneSerializeAndExportMs = performance.now() - serializeStart;
  await writeFile(join(definition.output, "scene.svg"), svg);
  const checks = verifyGeometry(model, reference, definition.viewStyle);
  const quality = summarizeGeometry(model, reference);
  const result = { source: definition.path || "synthetic", scope: definition.scope, session,
    sourceSha256: sha256(input.text), levelSha256: input.levelText ? sha256(input.levelText) : null,
    semanticSha256: hashJson(semantic), dotSha256: sha256(dot), geometrySha256: hashJson(reference), svgSha256: sha256(svg),
    graphvizVersion: viz.graphvizVersion, engineWarnings, inputNodes: imported.model.nodes.length, inputEdges: imported.model.edges.length,
    depth: view.analysis.depth, quality, checks: { ...checks, ...sceneChecks, permutationDot: true, permutationGeometry: true, repeatGeometry: true },
    timingsMs: { initialize: initializeMs, importAndAnalysis: importAndAnalysisMs, query: queryMs, projection: projectionMs,
      engineCold: engineSamples[0], engineWarm: sampleSummary(engineSamples.slice(1)),
      geometryCold: geometrySamples[0], geometryWarm: sampleSummary(geometrySamples.slice(1)),
      permutationOracle: permutationOracleMs, sceneCreate: sceneCreateMs, sceneSerializeAndExport: sceneSerializeAndExportMs },
    memory: { processRssAfterBytes: process.memoryUsage().rss, workerHeapUsedAfterBytes: process.memoryUsage().heapUsed,
      processLifetimeMaxRssKiB: process.resourceUsage().maxRSS, note: "RSS covers the entire Node process, including parent and preceding workers; this is not isolated per-case peak memory." } };
  await json("result.json", result);
  return result;
}
