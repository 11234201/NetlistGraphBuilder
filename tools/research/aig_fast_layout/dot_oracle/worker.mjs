import { parentPort, workerData } from "node:worker_threads";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { instance } from "../../../../src/platform/graphviz_vendor.js";
import { graphvizJsonToGeometry } from "../../../../src/layout/graphviz_geometry.js";
import { serializeWorkerError } from "../../../../src/foundation/worker_error.js";
import { sanitizeLogDetails } from "../../../../src/foundation/log_details.js";
import { sha256, hashJson, verifyGeometry } from "../../aig_dot_baseline/validation.mjs";

let sequence = 0;
const phase = value => parentPort.postMessage({ type: "phase", sequence: ++sequence, phase: value });
const save = (name, value) => writeFile(join(workerData.output, name), JSON.stringify(value, null, 2) + "\n");
try { parentPort.postMessage({ type: "result", result: await capture(workerData) }); }
catch (error) { parentPort.postMessage({ type: "failure", error: serializeWorkerError(error) }); }

async function capture(definition) {
  phase("oracle-input");
  assert.ok(["1", "2", "3", "full"].includes(definition.oraclePhase), "Invalid oracle phase");
  assert.equal(definition.graphvizVersion, "16.1.0", "Phase source references are pinned to Graphviz 16.1.0");
  assert.equal(sha256(definition.dot), definition.dotSha256, "Oracle DOT identity mismatch");
  phase("oracle-initialize");
  const viz = await instance();
  assert.equal(viz.graphvizVersion, definition.graphvizVersion, "Oracle must use the pinned production engine");
  const graphAttributes = definition.oraclePhase === "full" ? {} : { phase: definition.oraclePhase };
  phase(`oracle-render-${definition.oraclePhase}`);
  const start = performance.now();
  const rendered = viz.renderFormats(definition.dot, ["json", "dot"], { engine: "dot", graphAttributes });
  const renderAndTwoFormatsMs = performance.now() - start;
  if (rendered.status !== "success") throw Object.assign(new Error(rendered.errors.map(error => error.message).join("\n") || "Graphviz phase render failed"), {
    code: "AIG_DOT_ORACLE_RENDER_FAILED", diagnostic: { oraclePhase: definition.oraclePhase }, errors: rendered.errors });
  phase("oracle-validate");
  const raw = JSON.parse(rendered.output.json);
  const used = new Set(definition.model.edges.flatMap(edge => [edge.source, edge.target]));
  const expected = definition.model.nodes.filter(node => node.kind !== "constant" || definition.model.focused || used.has(node.id));
  const ids = new Set(expected.map(node => node.id));
  const nodes = [];
  for (const item of raw.objects || []) {
    const id = String(item.id || item.name);
    if (!ids.has(id)) continue; // Graphviz also emits rank subgraphs in objects.
    const node = { id };
    if (definition.oraclePhase !== "full") {
      node.rank = integer(item.rank, "rank", id);
      if (definition.oraclePhase !== "1") node.order = integer(item.order, "order", id);
    }
    if (["3", "full"].includes(definition.oraclePhase)) {
      const position = String(item.pos).split(",").map(Number);
      assert.ok(position.length === 2 && position.every(Number.isFinite), `Invalid position: ${id}`);
      node.position = { x: position[0], y: position[1] };
      node.widthInches = Number(item.width); node.heightInches = Number(item.height);
      assert.ok(node.widthInches > 0 && node.heightInches > 0, `Invalid measured size: ${id}`);
      node.serialized = { position: String(item.pos), widthInches: String(item.width), heightInches: String(item.height) };
    }
    nodes.push(node);
  }
  nodes.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  assert.deepEqual(nodes.map(node => node.id), [...ids].sort(), "Phase oracle real-node identities differ");
  let geometrySha256 = null, frozenGeometryEqual = null;
  if (definition.oraclePhase === "full") {
    const geometry = graphvizJsonToGeometry(raw, { nodeLabels: new Map(expected.map(node => [node.id, node.label])) });
    verifyGeometry(definition.model, geometry, definition.viewStyle);
    geometrySha256 = hashJson(geometry);
    if (definition.geometrySha256) {
      assert.equal(geometrySha256, definition.geometrySha256, "Full phase differs from frozen production geometry");
      frozenGeometryEqual = true;
    }
    await save("geometry.json", geometry);
  }
  await writeFile(join(definition.output, "graphviz.json"), rendered.output.json);
  await writeFile(join(definition.output, "graphviz.dot"), rendered.output.dot);
  const result = { schema: "aig-dot-phase-oracle.v1", oraclePhase: definition.oraclePhase,
    graphvizVersion: viz.graphvizVersion, dotSha256: definition.dotSha256, graphAttributes,
    referenceSourceCommit: "e41c710710be080ad37af1b51c6e2f8beffa9ee5", nodes,
    geometrySha256, frozenGeometryEqual, warnings: sanitizeLogDetails(rendered.errors),
    timingsMs: { renderAndTwoFormats: renderAndTwoFormatsMs },
    scope: { engine: "production-vendored-WASM", internalVirtualNodesIncluded: false,
      positionsValid: ["3", "full"].includes(definition.oraclePhase), coordinateSystem: "Graphviz points, y upward",
      timingIsPhaseOnly: false, description: "Each stage reruns from the original DOT and includes all preceding phases plus JSON and DOT output. Stages 1/2 expose no placement positions in this normalized record." } };
  await save("nodes.json", result);
  return result;
}
function integer(value, field, id) {
  assert.ok(typeof value === "string" && /^\d+$/.test(value), `Missing or invalid ${field} attribute: ${id}`);
  const number = Number(value);
  assert.ok(Number.isSafeInteger(number), `Out-of-range ${field}: ${id}`);
  return number;
}
