import assert from "node:assert/strict";
import test from "node:test";
import { buildModuleFullGraph, buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { buildCompareWorkspace, prepareCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { createWorkspaceArtifactCache } from "../../src/app/workspaceArtifactCache.js";
import { netlistFeature } from "../../src/domains/netlist/netlist_feature.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { ElkLayoutProvider } from "../../src/layout/elkLayoutProvider.js";
import Elk from "../../vendor/elkjs-0.11.1/lib/elk.bundled.js";

const source = "module top(input a, output y); sg13g2_buf_1 u(.A(a), .X(y)); endmodule";
const cell = (graph) => graph.nodes.find((node) => node.id === "cell:u");
function setup() {
  const document = netlistFeature.importSource({ name: "builtin.v", text: source }, { documentId: "builtin" });
  return { document, options: { module: document.model.modules[0], moduleLibrary: document.model.modules,
    useFanoutHubs: false, artifactCache: createWorkspaceArtifactCache(),
    artifactIdentity: { documentId: "builtin", sourceRevision: 1, sessionId: "single" } } };
}

test("full graph cache separates explicit inference policies across active providers", () => {
  const { document, options } = setup();
  const original = structuredClone(document.model);
  const active = buildModuleFullGraph(options);
  const legacy = buildModuleFullGraph({ ...options, builtinCellRecognition: false });
  assert.equal(cell(active).gateKind, "buf");
  assert.equal(cell(active).pinDirections.X.direction, "output");
  assert.equal(cell(legacy).gateKind, "blackbox");
  assert.notEqual(active, legacy);
  assert.equal(buildModuleFullGraph(options), active);
  assert.equal(buildModuleFullGraph({ ...options, preserveLegacyProjection: true }), legacy);
  assert.equal(buildModuleFullGraph({ ...options, layoutProvider: new ElkLayoutProvider({ elkFactory: () => new Elk() }),
    builtinCellRecognition: true }), active);
  assert.deepEqual(document.model, original);
});

test("Single and Compare apply the same explicit inference policy with both active providers", async () => {
  const { options } = setup();
  for (const layoutProvider of [getLayoutProvider(), new ElkLayoutProvider({ elkFactory: () => new Elk() })]) {
    for (const builtinCellRecognition of [true, false]) {
      const common = { ...options, layoutProvider, builtinCellRecognition };
      const single = await buildModuleWorkspace(common);
      assert.equal(cell(single.fullGraph).gateKind, builtinCellRecognition ? "buf" : "blackbox");
      const compareOptions = { ...common, leftModule: options.module, rightModule: options.module, forceWhole: true };
      const prepared = prepareCompareWorkspace(compareOptions);
      const compare = await buildCompareWorkspace(compareOptions);
      for (const side of ["left", "right"]) {
        assert.equal(cell(prepared.fullGraphs[side]).gateKind, builtinCellRecognition ? "buf" : "blackbox");
        assert.equal(compare.fullGraphs[side], prepared.fullGraphs[side]);
      }
    }
  }
});

test("domain view and hierarchy queries honor the inference policy without stale templates", () => {
  const { document } = setup();
  const root = { rootModuleName: "top", kind: "net", localId: "y" };
  for (const options of [{}, { builtinCellRecognition: false }, {}, { preserveLegacyProjection: true }, {}]) {
    const expected = options.builtinCellRecognition === false || options.preserveLegacyProjection ? "blackbox" : "buf";
    const view = netlistFeature.queryView(document, { unitId: "top" }, options);
    const hierarchy = netlistFeature.queryHierarchy(document, root, { ...options, direction: "fanin" });
    assert.equal(cell(view.fullGraph).gateKind, expected);
    assert.equal(hierarchy.nodes.find((node) => node.localId === "u").semantics.kind, expected);
  }
});
