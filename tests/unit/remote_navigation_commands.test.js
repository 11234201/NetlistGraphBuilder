import test from "node:test";
import assert from "node:assert/strict";
import { createRemoteRenderCompletion } from "../../src/app/remote_render_completion.js";
import { hierarchyRows, inspectNetlist, objectRecord, resolveNetlistObject } from "../../src/app/remote_object_queries.js";
import { objectRefToNodeId } from "../../src/domains/netlist/graph_object_refs.js";
import { resolveLayoutGoldenModule } from "../../src/app/layoutGoldenImport.js";
import { compareSelectionId } from "../../src/domains/netlist/compare_objects.js";
import { renderCompareSelectionHighlights } from "../../src/app/compare_selection_highlights.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { withInspectorParentBindings } from "../../src/domains/netlist/inspector_parent_bindings.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { createNavigationCommands } from "../../src/app/remote_navigation_commands.js";
import { createLayoutCommands } from "../../src/app/remote_layout_commands.js";
import { buildModuleHierarchy } from "../../src/domains/netlist/module_hierarchy.js";

const busSource = "module top(input [7:0] a, output [3:0] hi,lo); assign hi=a[7:4]; assign lo=a[3:0]; endmodule";

test("hierarchy enter requires an explicit parent under truncation and exits Compare only on success", async () => {
  const design = parseVerilog(`module top(); mid first(); mid last(); endmodule
    module mid(); leaf g(); endmodule module leaf(); endmodule`);
  const full = { nodes: [{ id: "cell:g", kind: "cell", referencedModuleName: "leaf", ref: { instance: "g" } }], edges: [] };
  for (const compare of [false, true]) {
    const calls = [];
    const view = { full, graph: full, moduleName: "mid", compare, side: compare ? "left" : null };
    const tree = buildModuleHierarchy(design, { maximumNodes: 3 });
    assert.ok(tree.truncated);
    const execute = createNavigationCommands({
      read: () => view, hierarchy: () => tree, domainWorkbench: { navigation: { read: () => null } },
      renderCompletion: createRemoteRenderCompletion(), actions: {
        exitCompareView: options => calls.push(["exit", options]), selectModule: (...args) => calls.push(args)
      }
    });
    const enter = () => execute({ name: "hierarchy enter", args: ["g"], opts: compare ? { side: "A" } : {} });
    for (const occurrence of [null, { rootModuleName: "mid", occurrencePath: [] }]) {
      view.occurrence = occurrence;
      await assert.rejects(enter(), { code: "OCCURRENCE_REQUIRED", candidates: [JSON.stringify(["top", "first"])] });
    }
    assert.deepEqual(calls, []);
    view.occurrence = { rootModuleName: "top", occurrencePath: ["first"] };
    const target = await enter();
    assert.deepEqual(target.occurrencePath, ["first", "g"]);
    if (compare) assert.deepEqual(calls.shift(), ["exit", { deferSingleRender: true }]);
    assert.deepEqual(calls, [["leaf", { rootModuleName: "top", occurrencePath: ["first", "g"] }]]);
  }
});

test("remote hierarchy enter rejects an explicit blackbox implementation before navigation", async () => {
  const node = { id: "cell:macro", kind: "cell", referencedModuleName: "iface", ref: { instance: "macro", blackbox: true } };
  const full = { nodes: [node], edges: [] }, view = { full, graph: full, moduleName: "top" }; let opened = 0;
  const execute = createNavigationCommands({ read: () => view, hierarchy: () => [],
    domainWorkbench: { navigation: { read: () => null } }, actions: { selectModule() { opened++; } } });
  await assert.rejects(execute({ name: "hierarchy enter", args: ["macro"], opts: {} }), { code: "NOT_SUBMODULE" });
  assert.equal(opened, 0); assert.equal(view.full, full);
});

test("remote signal intervals resolve source identities and inspect only their actual loads", () => {
  const full = buildSchematicGraph(parseVerilog(busSource).modules[0]);
  const before = structuredClone(full);
  const view = { documentId: "bus-doc", sourceRevision: 3, moduleName: "top", full };
  for (const [range, output] of [["a[7:4]", "hi"], ["a[4:7]", "hi"], ["a[3:0]", "lo"]]) {
    const item = resolveNetlistObject(view, { kind: "net", localId: range });
    assert.equal(item.id, `net:${range}`);
    assert.equal(resolveNetlistObject(view, objectRecord(view, item)).id, item.id);
    const inspection = inspectNetlist(view, item, () => null);
    const loads = inspection.connections.filter(row => row.pin === "load");
    assert.equal(loads.length, 4);
    assert.ok(loads.every(row => row.peerTargets.every(target => target.id.startsWith(`output:${output}_`))));
  }
  assert.throws(() => resolveNetlistObject(view, "net:a[19:18]"), { code: "OBJECT_NOT_FOUND" });
  assert.throws(() => resolveNetlistObject(view, { kind: "net", localId: "a[7:4]", documentId: "old" }), { code: "STALE_REFERENCE" });
  assert.deepEqual(full, before);
});

test("remote ranges retain compact wide signals and exact escaped scalar identities", () => {
  const full = buildSchematicGraph(parseVerilog("module top(input [65535:0] a, output [65535:0] y); assign y=a; endmodule").modules[0]);
  const view = { full, moduleName: "top" };
  const inspection = inspectNetlist(view, resolveNetlistObject(view, "net:a[65535:32768]"), () => null);
  assert.ok(full.nodes.length <= 4);
  assert.equal(inspection.signalConnections.drivers.stats.materializedBits, 0);
  assert.equal(inspection.signalConnections.loads.stats.materializedBits, 0);
  assert.deepEqual(inspection.signalRange, { signalId: "a", left: 65535, right: 32768 });

  const escaped = buildSchematicGraph(parseVerilog("module top(input \\a[7:4] , output y); BUF u(.A(\\a[7:4] ),.Y(y)); endmodule").modules[0]);
  const escapedView = { full: escaped, moduleName: "top" };
  const scalar = inspectNetlist(escapedView, resolveNetlistObject(escapedView, "net:a[7:4]"), () => null);
  assert.equal(scalar.signalRange, undefined);
  assert.equal(scalar.connections.filter(row => row.pin === "load")[0].peerTargets[0].id, "cell:u");
});

for (const side of [null, "left", "right"]) {
  test(`remote selection receipts retain a source interval; side=${side}`, async () => {
    const full = buildSchematicGraph(parseVerilog(busSource).modules[0]);
    const view = { full, graph: full, moduleName: "top", documentId: "bus-doc", sourceRevision: 1,
      compare: Boolean(side), side, selectedSide: side, selected: null };
    const execute = createNavigationCommands({ read: () => view,
      domainWorkbench: { navigation: { read: () => null } },
      actions: {
        setSelectedNet(name) { view.selected = `net:${name}`; },
        selectCompareObject(kind, name, _focus, targetSide) {
          assert.equal(kind, "net"); assert.equal(targetSide, side); view.selected = `net:${name}`;
        }
      }
    });
    const request = (name, args = []) => execute({ name, args, opts: side ? { side: side === "left" ? "A" : "B" } : {} });
    const selected = await request("selection set", ["net:a[7:4]"]);
    assert.equal(selected.selection.id, "net:a[7:4]");
    assert.deepEqual((await request("selection get")).selection, selected.selection);
    await assert.rejects(request("selection set", ["net:a[19:18]"]), { code: "OBJECT_NOT_FOUND" });
    assert.deepEqual((await request("selection get")).selection, selected.selection);
  });
}

test("remote routing rejects inspection-only intervals before changing overrides", async () => {
  const full = buildSchematicGraph(parseVerilog(busSource).modules[0]);
  const view = { full, moduleName: "top" }, overrides = new Set();
  const failure = new Error("routing override failed");
  let injected = false;
  const layout = createLayoutCommands({ read: () => view, renderCompletion: createRemoteRenderCompletion(),
    netRouting: {
      setEnabled(name, enabled) {
        if (injected) throw failure;
        if (enabled) overrides.delete(name); else overrides.add(name);
      },
      isEnabled: name => !overrides.has(name)
    }
  });
  const route = name => layout({ name: "net route", args: [name, "off"], opts: {} }, view);
  await assert.rejects(route("a[7:4]"), { code: "INVALID_ARGUMENT" });
  assert.equal(overrides.size, 0);
  const exact = full.edges[0].net;
  assert.deepEqual(await route(exact), { net: exact, enabled: false });
  assert.deepEqual([...overrides], [exact]);
  injected = true;
  await assert.rejects(route(exact), error => error === failure);
  assert.deepEqual([...overrides], [exact]);
});

test("command receipts await nested rendering without waiting on unrelated UI work", async () => {
  const tracker = createRemoteRenderCompletion();
  let first, follow, done = false;
  const request = tracker.run(() => {
    first = tracker.callbacks({onRendered:() => { follow = tracker.callbacks({},"onCommitted"); }});
    return "receipt";
  }).then(value => { done = true; return value; });
  const userRender = {onRendered() {}};
  assert.equal(tracker.callbacks(userRender),userRender);
  first.onRendered();
  await Promise.resolve();
  assert.equal(done,false);
  follow.onCommitted();
  assert.equal(await request,"receipt");
});

test("render receipts propagate the original error and distinguish cancellation", async () => {
  const tracker = createRemoteRenderCompletion();
  const cause = new Error("worker failed",{cause:new Error("missing scene")});
  await assert.rejects(tracker.run(() => { tracker.callbacks({}).onFailed(cause); }), err => err === cause);
  await assert.rejects(tracker.run(() => { tracker.callbacks({}).onCancelled(); }), {name:"AbortError"});
  await assert.rejects(tracker.run(() => { tracker.observe(Promise.reject(cause)); }), err => err === cause);
});

test("scoped object results enforce document revision, side, instance and canonical kind", () => {
  const graph = {nodes:[{id:"cell:escaped/name",kind:"cell",ref:{instance:"escaped/name"},label:"display"},
    {id:"input:escaped/name",kind:"input",ref:{name:"escaped/name"},label:"display"}],edges:[{net:"escaped/name"}]};
  const view = {documentId:"doc",sourceRevision:0,side:"left",moduleName:"leaf",full:graph,
    occurrence:{rootModuleName:"top",occurrencePath:["a/b"]}};
  const ref = objectRecord(view,resolveNetlistObject(view,"cell:escaped/name"));
  assert.equal(resolveNetlistObject(view,JSON.stringify(ref)).id,ref.id);
  assert.equal(resolveNetlistObject(view,"net:escaped/name").kind,"net");
  assert.throws(() => resolveNetlistObject(view,"display"),{code:"AMBIGUOUS_OBJECT"});
  assert.throws(() => resolveNetlistObject(view,{...ref,kind:"input"}),{code:"OBJECT_NOT_FOUND"});
  for (const scope of [{side:"B"},{documentId:"new"},{sourceRevision:1},{occurrencePath:["a","b"]}]) {
    assert.throws(() => resolveNetlistObject(view,{...ref,...scope}),{code:"STALE_REFERENCE"});
  }
  assert.throws(() => resolveNetlistObject({...view,sourceRevision:1},ref),{code:"STALE_REFERENCE"});
  assert.equal(objectRefToNodeId({kind:"net",localId:"escaped/name"},null),"net:escaped/name");
});

test("occurrence IDs preserve segment boundaries and Golden rejects a removed occurrence", () => {
  const leaf = path => ({rootModuleName:"top",moduleName:"leaf",canonicalOccurrencePath:path,children:[]});
  const ids = hierarchyRows([leaf(["a/b"]),leaf(["a","b"])]).map(row => row.id);
  assert.notEqual(...ids);
  const design = {modules:[{name:"top",cells:[{instance:"a/b",type:"leaf"}]},{name:"leaf",cells:[]}]};
  const imported = path => ({moduleName:"leaf",display:{occurrenceContext:{rootModuleName:"top",occurrencePath:path}}});
  assert.equal(resolveLayoutGoldenModule(design,imported(["a/b"])).name,"leaf");
  assert.throws(() => resolveLayoutGoldenModule(design,imported(["a","b"])),{code:"OCCURRENCE_NOT_FOUND"});
});

test("Compare preserves per-side selections while highlighting the homolog on the other canvas", () => {
  const graph = {nodes:["first","second"].map(name => ({id:"cell:"+name,kind:"cell",ref:{instance:name}}))};
  function mount() {
    const nodes = Object.fromEntries(graph.nodes.map(node => {
      const classes = new Set();
      return [node.id,{classes,classList:{
        add:value => classes.add(value),remove:(...values) => values.forEach(value => classes.delete(value))
      }}];
    }));
    return {nodes,querySelectorAll:() => Object.values(nodes),
      querySelector(selector) {
        const id = selector.match(/data-node-id="([^"]+)"/)?.[1];
        return id ? nodes[id.replace(/\\(.)/g, "$1")] : null;
      }};
  }
  const refs = {left:{kind:"cell",localId:"first"},right:{kind:"cell",localId:"second"}};
  const elements = {leftMount:mount(),rightMount:mount()};
  const compare = {selectedSide:"right",graphs:{left:graph,right:graph}};
  const render = () => renderCompareSelectionHighlights({compare,elements,readSelection:side => refs[side]});
  render();
  assert.equal(compareSelectionId(graph,refs.left),"cell:first");
  assert.equal(compareSelectionId(graph,refs.right),"cell:second");
  assert.deepEqual([...elements.leftMount.nodes["cell:first"].classes],["is-selected"]);
  assert.deepEqual([...elements.leftMount.nodes["cell:second"].classes],["is-compare-counterpart"]);
  refs.right = null;
  compare.selectedSide = null;
  render();
  assert.equal(compareSelectionId(graph,refs.right),null);
  assert.equal(elements.rightMount.nodes["cell:second"].classes.size,0);
  assert.equal(elements.leftMount.nodes["cell:second"].classes.size,0);
  assert.ok(elements.leftMount.nodes["cell:first"].classes.has("is-selected"));
});

for (const side of [null, "left", "right"]) {
  test("inspect follow verifies the parent binding on the requested side before any local selection; side=" + side, async () => {
    const design = parseVerilog("module child(input a,b,output y); AND2_X1 g(.A1(a),.A2(b),.ZN(y)); endmodule " +
      "module top(input a,b,output y); child inst(.a(b),.b(a),.y(y)); endmodule");
    const [child, top] = design.modules;
    const graph = module => buildSchematicGraph(module, { moduleLibrary: design.modules });
    const full = graph(child), parent = graph(top);
    const view = { full, graph: full, moduleName: "child", documentId: "hierarchy", sourceRevision: 7,
      compare: Boolean(side), side, selectedSide: side === "left" ? "right" : "left", selected: "cell:g",
      occurrence: { rootModuleName: "top", occurrencePath: ["inst"] } };
    let calls = 0;
    async function navigate(target, requestedSide = null) {
      calls++;
      assert.equal(requestedSide, side);
      assert.equal(view.selected, "cell:g");
      assert.equal(target.moduleName, "top");
      await Promise.resolve();
      Object.assign(view, { graph: parent, full: parent, selected: "net:" + target.name, moduleName: target.moduleName,
        occurrence: { rootModuleName: target.rootModuleName, occurrencePath: target.occurrencePath } });
    }
    const execute = createNavigationCommands({ read: () => view, renderCompletion: createRemoteRenderCompletion(),
      domainWorkbench: { navigation: { read: () => null } },
      actions: {
        currentHierarchyInspectionContext(requestedSide) {
          assert.equal(requestedSide, side);
          return withInspectorParentBindings({ design, currentModule: child, ...view.occurrence });
        },
        navigateCompareSelectionTarget: navigate, navigateSingleSelectionTarget: navigate
      }
    });
    const opts = side ? { side: side === "left" ? "A" : "B" } : {};
    const rows = await execute({ name: "inspect connections", args: ["cell:g"], opts: { ...opts, group: "parent" } });
    const target = rows.items.find(row => row.boundary === "child.a").target;
    assert.equal(target.name, "b");
    const follow = value => execute({ name: "inspect follow", args: [JSON.stringify(value)], opts });
    await assert.rejects(follow({ ...target, occurrencePath: ["wrong"] }), { code: "STALE_REFERENCE" });
    await assert.rejects(follow({ ...target, side: side ? null : "A" }), { code: "STALE_REFERENCE" });
    await assert.rejects(follow({ ...target, name: "fake" }), { code: "STALE_REFERENCE" });
    assert.equal(calls, 0);
    const result = await follow(target);
    assert.equal(result.selection.moduleName, "top");
    assert.equal(result.selection.name, "b");
    assert.deepEqual(result.selection.occurrencePath, []);
    await assert.rejects(follow(target), { code: "STALE_REFERENCE" });
    assert.equal(calls, 1);
  });
}

for (const side of [null, "left", "right"]) {
  test("remote links reprove terminal, bit and intersection together before navigation; side=" + side, async () => {
    const { modules } = parseVerilog("module top(input [7:0] a, output [3:0] y); BUF u(.A({a[7:6],a[2:1]}),.Y(y)); endmodule");
    const full = buildWorkspaceGraph(modules[0], { connectionMode: "bits", moduleLibrary: modules });
    const view = { full, graph: full, moduleName: "top", documentId: "doc", sourceRevision: 7,
      compare: Boolean(side), side, selectedSide: side, selected: "net:a[7:0]" };
    const calls = [];
    function navigate(target, actualSide = null) {
      assert.equal(actualSide, side);
      calls.push(target);
      view.selected = target.kind === "node" ? target.id : "net:" + target.name;
      view.selectedRef = target.terminalId ? { documentId: "doc", unitId: "top", kind: "cell", localId: "u", terminalId: target.terminalId } : null;
    }
    const execute = createNavigationCommands({ read: () => view,
      renderCompletion: { run: callback => callback() }, domainWorkbench: { navigation: { read: () => null } },
      actions: { selectionTargetExists: () => true, navigateSingleSelectionTarget: navigate, navigateCompareSelectionTarget: navigate }
    });
    const opts = side ? { side: side === "left" ? "A" : "B" } : {};
    const follow = target => execute({ name: "inspect follow", args: [JSON.stringify(target)], opts });
    const { items } = await execute({ name: "inspect connections", args: [], opts: { ...opts, group: "load" } });
    assert.deepEqual(items.map(row => row.netTarget.name), ["a[7:6]", "a[2:1]"]);
    const [first, second] = items[0].peerTargets, range = items[0].netTarget;
    assert.equal(first.terminalId, "A{3}");
    for (const fake of [{ ...first, terminalId: second.terminalId }, { ...first, signalRange: second.signalRange },
      { ...first, terminalId: "fake" }, { ...first, origin: undefined }, { ...range, name: "a[7:0]" },
      { ...range, signalRange: items[1].netTarget.signalRange }]) {
      await assert.rejects(follow(fake), { code: "STALE_REFERENCE" });
    }
    view.graph = { ...full, edges: [], nodes: [] };
    await assert.rejects(follow(first), { code: "OBJECT_NOT_VISIBLE" });
    await assert.rejects(follow(range), { code: "OBJECT_NOT_VISIBLE" });
    assert.equal(calls.length, 0);
    view.graph = full;
    assert.equal((await follow(first)).selection.objectRef.terminalId, first.terminalId);
    assert.equal((await follow(range)).selection.id, "net:a[7:6]");
    assert.equal(calls.length, 2);
  });
}
