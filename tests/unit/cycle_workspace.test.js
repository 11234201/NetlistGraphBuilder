import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createWorkspaceComputeRuntime } from "../../src/domains/netlist/workspace_compute_runtime.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { createModuleWorker } from "../helpers/module_worker.js";

const source = await readFile(new URL("../fixtures/multibit/cycle_families.v", import.meta.url), "utf8");
const moduleLibrary = parseVerilog(source).modules;
const entry = new URL("../../src/app/workspace_compute_controller.js", import.meta.url);
function createRuntime(t) {
  const compute = createWorkspaceComputeRuntime(() => createModuleWorker(entry));
  t.after(() => compute.dispose());
  return compute;
}
function options(module, connectionMode) {
  return { module, moduleLibrary, layoutProvider: getLayoutProvider(), presentationPolicy: { connectionMode },
    artifactIdentity: { documentId: "families", sourceRevision: 1, sessionId: "single" } };
}
function verifyWorkspace({ graph, fullGraph, scene }, name) {
  assert.equal(fullGraph.moduleName, name);
  assert.equal(graph.layoutStatus, "routed", name);
  assert.deepEqual(validateLayoutGraph(graph, { checkBounds: true }), [], name);
  assert.match(renderSvgScene(scene), /<svg/);
  const warnings = fullGraph.diagnostics?.map(item => item.code) || [];
  if (name === "latch") {
    // The RTL subset retains an unsupported level-sensitive process as a boundary.
    assert.ok(warnings.includes("always-unsupported-statement"));
    assert.ok(fullGraph.nodes.some(node => node.kind === "implicit"));
  } else {
    assert.deepEqual(warnings, name === "alias_loop" ? ["alias-cycle"] : [], name);
  }
}

test("Whole Worker keeps sequential, combinational, apparent and pure alias feedback separate in Bus and Bits", async t => {
  const compute = createRuntime(t);
  const original = structuredClone(moduleLibrary);
  assert.deepEqual(moduleLibrary.map(m => m.name),
    ["register", "enabled", "latch", "shift", "feedback", "mutual", "self", "alias_loop", "ring", "mixed"]);
  for (const module of moduleLibrary) {
    for (const mode of ["bus", "bits"]) {
      const result = await compute.build(options(module, mode));
      verifyWorkspace(result, module.name);
      const { nodes, edges } = result.fullGraph;
      if (module.name === "ring") {
        const ids = nodes.filter(n => n.kind === "cell").map(n => n.id);
        assert.equal(ids.length, 2);
        for (const id of ids) assert.ok(edges.some(e => e.source === id && ids.includes(e.target) && id !== e.target));
      }
      if (module.name === "self" || module.name === "feedback") assert.ok(edges.some(e => e.source === e.target));
      if (module.name === "shift") assert.ok(edges.every(e => e.source === "input:a"));
    }
  }
  assert.deepEqual(moduleLibrary, original);
});

test("Focused feedback revisits a register once and Compare panes keep cycle diagnostics separate", async t => {
  const compute = createRuntime(t);
  const find = name => moduleLibrary.find(m => m.name === name);
  const input = options(find("ring"), "bus");
  const focused = await compute.build({ ...input, viewMode: "focused", focusedRootNodeIds: ["output:a"],
    faninDepth: 8, fanoutDepth: 8 });
  verifyWorkspace(focused, "ring");
  assert.equal(focused.graph.nodes.filter(n => n.kind === "cell").length, 2);
  const sides = await Promise.all(["left", "right"].map(side => {
    const module = find(side === "left" ? "alias_loop" : "register");
    return compute.build({ ...options(module, "bus"), artifactIdentity: { ...input.artifactIdentity, sessionId: side },
      compareQuery: { side, forceWhole: true, ports: ["clk", "d", "q"] } });
  }));
  verifyWorkspace(sides[0], "alias_loop");
  verifyWorkspace(sides[1], "register");
});
