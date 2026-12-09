import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createNetlistScene } from "../src/domains/netlist/netlist_scene.js";
import { getDisplayScene } from "../src/render/display_scene.js";
import { getSceneSpatialIndex } from "../src/render/scene_spatial_index.js";
import { measureDisplaySceneHits } from "../tests/e2e/display_scene_hit_probes.mjs";

export function auditDisplayScene(graph) {
  const svg = createNetlistScene(graph);
  const sceneStarted = performance.now();
  const sceneCpu = process.cpuUsage();
  const scene = getDisplayScene(svg);
  const sceneMs = performance.now() - sceneStarted;
  const sceneCpuMs = elapsedCpuMs(sceneCpu);
  const indexStarted = performance.now();
  const indexCpu = process.cpuUsage();
  const index = getSceneSpatialIndex(scene);
  const indexMs = performance.now() - indexStarted;
  const indexCpuMs = elapsedCpuMs(indexCpu);
  const hits = measureDisplaySceneHits(scene, index);
  assert.equal(hits.nodes, svg.nodeCount, "DisplayScene must include every SVG node");
  assert.equal(hits.wireItems, svg.edgeCount, "DisplayScene must include every SVG wire item");
  return { sceneMs, sceneCpuMs, indexMs, indexCpuMs, ...hits };
}

function elapsedCpuMs(start) {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
}
