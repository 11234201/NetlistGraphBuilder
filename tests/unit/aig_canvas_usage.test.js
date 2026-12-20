import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { instance } from "../../vendor/graphviz/viz.js";
import { createDefaultDomainRegistry } from "../../src/bootstrap/default_domains.js";
import { createWorkspaceServices } from "../../src/app/workspace_services.js";
import { createDomainWorkspace } from "../../src/application/domain_workspace.js";
import { aigFeature } from "../../src/domains/aig/aig_feature.js";
import { changedFanoutNodes } from "../../src/domains/aig/aig_presentation.js";
import { nextAigFocus } from "../../src/ui/aig_canvas_focus.js";
import { applyAigShapeStyles } from "../../src/ui/aig_shape_styles.js";
import { aigExample, openAigExample } from "../../src/app/aig_example.js";
import { createDomainViewCommands } from "../../src/app/domain_view_commands.js";

test("a failed Netlist replacement keeps the pending AIG recovery collection", () => {
  let cleared = 0;
  const controller = createDomainViewCommands({ readWorkspace: () => null,
    collection: { list: () => [{ id: "g1" }] }, leave() { cleared++; } });
  const load = fn => controller.routeCommand("loadQuickInputText", fn, ["module", { kind: "netlist" }]);
  const error = new Error("bad design");
  assert.throws(() => load(() => { throw error; }), value => value === error);
  assert.equal(cleared, 0);
  load((_, options) => options.onDesignParsed());
  assert.equal(cleared, 1);
});

test("offline AIG example matches the distributed BLIF and logs an append failure once without navigating", async () => {
  const original = readFileSync(new URL("../../examples/" + aigExample.name, import.meta.url), "utf8");
  assert.equal(aigExample.text, original.replaceAll("\r\n", "\n"));
  const error = new Error("Capacity reached"), calls = [];
  const context = { documentId: "current" };
  const request = { isCurrent: () => true };
  const params = { active: true, request, addGraphs: async () => { throw error; },
    collection: { switchTo: assert.fail }, diagnostics: { context: () => context, failure: (...args) => calls.push(args) } };
  await openAigExample(params);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], error);
  assert.equal(calls[0][2], "aig.example.open");
  assert.equal(calls[0][5], context);
  await openAigExample({ ...params, request: { isCurrent: () => false } });
  assert.equal(calls.length, 1);
});

test("geometry is private to a graph and reused across reactivation and metadata-only changes in either style", async () => {
  const services = createWorkspaceServices();
  const viz = await instance();
  let renders = 0;
  const layout = { version: "usage-test", render: async dot => {
    renders++;
    return JSON.parse(viz.renderString(dot, { format: "json" }));
  } };
  const useCase = createDomainWorkspace({ documents: services.documents, sessions: services.viewSessions,
    jobs: services.workspaceJobs, registry: createDefaultDomainRegistry(), layout, onCommit() {} });
  const source = { text: readFileSync(new URL("../fixtures/aig/ci_metadata.blif", import.meta.url), "utf8"), name: "top.blif" };
  const a = {}, b = {};
  const open = (geometryIdentity, viewStyle = "abc", levelFile, previous) =>
    useCase.open("aig", { ...source, levelFile }, { geometryIdentity, presentationPolicy: { viewStyle } }, null, previous);
  const first = await open(a);
  const second = await open(b);
  const input = first.document.model.model.provenance.find(ref => ref.id === "node_30").nodeId;
  assert.equal(renders, 2, "same-name source in another graph has a separate namespace");
  assert.deepEqual((await open(a)).geometry, first.geometry);
  assert.deepEqual((await open(b)).geometry, second.geometry);
  assert.equal(renders, 2);
  const csv = (note, level = 5) => ({ name: "ci.csv", text: "ci,newCiLv,note\nnode_30," + level + "," + note });
  for (const style of ["abc", "standard"]) {
    const before = await open(b, style, csv("one"));
    const count = renders;
    const after = await open(b, style, csv("two"), before.document);
    assert.deepEqual(after.geometry, before.geometry);
    assert.equal(after.document.sourceRevision, 2);
    assert.match(JSON.stringify(after.query.nodeById.get(input).ciInputData), /two/);
    assert.equal(renders, count);
    const changed = await open(b, style, csv("three", 7), after.document);
    assert.equal(renders, count + 1);
    assert.equal(changed.query.nodeById.get(input).level, 7);
  }
  const usage = aigFeature.resourceUsage();
  assert.ok(usage.cacheEntries <= usage.maxEntries && usage.cacheNodes <= usage.maxNodes);
  const oldCount = renders;
  await open(a);
  assert.equal(renders, oldCount + 1, "evicted entries are recomputed");
});

test("threshold updates visit only crossing nodes and keyboard navigation preserves slots and direction", () => {
  const model = { nodes: ["a", "b", "c"].map(id => ({ id })) }, analysis = { fanout: { a: 240, b: 240, c: 1 } };
  const change = (a, b) => [...changedFanoutNodes(model, analysis,
    { fanout: true, fanoutThreshold: a }, { fanout: true, fanoutThreshold: b })];
  assert.deepEqual(change(3, 4), []);
  assert.deepEqual(change(240, 241), ["a", "b"]);
  assert.deepEqual(change(241, 240), ["a", "b"]);
  const displayAnalysis = { incoming: { c: ["e0", "e1"] }, outgoing: { a: ["e0"], b: ["e1"] } };
  const edgeById = new Map([["e0", { source: "a", target: "c" }], ["e1", { source: "b", target: "c" }]]);
  const step = (...args) => nextAigFocus({ displayAnalysis, displayQuery: { edgeById } }, ...args);
  assert.deepEqual(step("c", "ArrowDown"), { id: "e0", origin: "c" });
  assert.equal(step("e0", "ArrowRight", "c").id, "e1");
  assert.equal(step("e1", "ArrowDown").id, "b");
  assert.equal(step("e1", "ArrowUp").id, "c");
});

test("critical and fanout edits repaint only affected visible shapes, retaining analysis and inversion", () => {
  const nodes = ["driver", "critical", "load", "other"].map(id => ({ id, kind: "and" }));
  const edges = ["normal", "covered", "unrelated"].map(id => ({ id, inverted: true }));
  const workspace = {
    feature: aigFeature, displayModel: { nodes, edges },
    displayAnalysis: { fanout: { driver: 4, critical: 1, load: 3, other: 1 } },
    displayQuery: { nodeById: new Map(nodes.map(node => [node.id, node])),
      edgeById: new Map(edges.map(edge => [edge.id, edge])),
      criticalNodes: new Set(["driver", "critical"]), criticalEdges: new Set(["normal", "covered"]) }
  };
  const shape = (attributes = {}) => ({ attributes,
    getAttribute: key => attributes[key] ?? null,
    setAttribute(key, value) { attributes[key] = value; },
    removeAttribute(key) { delete attributes[key]; }
  });
  const driver = shape(), path = shape(), arrow = shape();
  const overlay = shape({ stroke: "purple", "stroke-width": "3.2", "stroke-dasharray": "5 4" });
  const visits = [];
  const elements = {
    get(id) {
      visits.push(id);
      return {
        hasAttribute: name => name === "data-aig-analysis-role" && id === "covered",
        querySelectorAll(selector) {
          if (id === "covered") {
            assert.equal(selector, ".aig-edge-path");
            return [overlay];
          }
          if (selector === ".aig-node-shape") return [id === "driver" ? driver : shape()];
          return [selector === ".aig-edge-path" ? path : arrow];
        }
      };
    }
  };
  const off = aigFeature.normalizePresentation({});
  const on = aigFeature.normalizePresentation({ critical: true, fanout: true, fanoutThreshold: 3 });
  applyAigShapeStyles(workspace, elements, off, on);
  assert.deepEqual(visits.sort(), ["covered", "critical", "driver", "load", "normal"]);
  assert.equal(driver.attributes.fill, "#fee2e2");
  assert.equal(driver.attributes.stroke, "#ea580c");
  assert.equal(arrow.attributes.fill, "#dc2626");
  assert.equal(path.attributes["stroke-dasharray"], "5 4");
  assert.deepEqual(overlay.attributes, { stroke: "purple", "stroke-width": "3.2", "stroke-dasharray": "5 4", "data-aig-critical": "" });
  visits.length = 0;
  applyAigShapeStyles(workspace, elements, on, { ...on, connectionHighlight: 2 });
  assert.deepEqual(visits, []);
  applyAigShapeStyles(workspace, elements, on, off);
  assert.equal(overlay.getAttribute("data-aig-critical"), null);
  assert.equal(path.attributes.stroke, "#64748b");
  assert.equal(arrow.attributes.fill, "#64748b");
});
