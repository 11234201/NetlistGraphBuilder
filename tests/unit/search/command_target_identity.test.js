import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../../src/parser/verilogParser.js";
import { buildSchematicGraph } from "../../../src/netlist/graph.js";
import { buildDesignSearchIndex, searchDesignIndex } from "../../../src/search/designSearch.js";
import { createNavigationCommands } from "../../../src/app/remote_navigation_commands.js";
import { resolveNetlistObject } from "../../../src/app/remote_object_queries.js";
import { createRemoteRenderCompletion } from "../../../src/app/remote_render_completion.js";
import { createAppState } from "../../../src/app/appState.js";
import { createCompareViewSessionBridge } from "../../../src/app/compare_view_session_bridge.js";

const source = String.raw`module A(input i,output \B:o ); BUF \B:u (.A(i),.Z(\B:o )); endmodule
module \A:B (input i,output o); BUF u(.A(i),.Z(o)); endmodule`;

test("search IDs preserve segment boundaries and only accept unambiguous old IDs", async () => {
  const { modules } = parseVerilog(source);
  for (const order of [modules, modules.toReversed()]) {
    const index = buildDesignSearchIndex({ modules: order });
    assert.equal(new Set(index.map(row => row.id)).size, index.length);
    const opened = [];
    const execute = createNavigationCommands({
      read: () => ({ documentId: "d", moduleName: "A", sourceRevision: 1 }),
      domainWorkbench: { navigation: { read: () => null } }, renderCompletion: { run: fn => fn() },
      search: query => searchDesignIndex(index, query), actions: { activateSearchResult: hit => opened.push(hit) }
    });
    const run = (name, arg) => execute({ name: "search " + name, args: [arg], opts: {} });
    for (const [kind, query] of [["cell", "u"], ["port", "o"], ["net", "o"]]) {
      const rows = (await run("find", query)).filter(hit => hit.legacyId === kind + ":A:B:" + query);
      assert.equal(rows.length, 2);
      await assert.rejects(run("open", kind + ":A:B:" + query), { code: "AMBIGUOUS_OBJECT" });
      for (const hit of rows) {
        for (const ref of [hit.id, JSON.stringify(hit)]) {
          await run("open", ref);
          assert.deepEqual(opened.pop(), hit);
        }
      }
      await run("find", "B:" + query);
      await run("open", kind + ":A:B:" + query);
      assert.equal(opened.pop().moduleName, "A");
    }
    await run("find", "A");
    for (const key of ["module:A", "module:A:B", "port:A:i"]) await run("open", key);
    assert.deepEqual(opened.map(hit => hit.moduleName), ["A", "A:B", "A"]);
  }
});

test("namespaced canonical names stay literal in typed references while IDs keep their meaning", () => {
  const graph = buildSchematicGraph(parseVerilog(String.raw`module T(input i,output o);
    wire w, \net:w ; BUF u(.A(i),.Z(w)); BUF \cell:u (.A(w),.Z(\net:w ));
    BUF \net:w (.A(\net:w ),.Z(o)); endmodule`).modules[0]);
  const view = { full: graph, graph, moduleName: "T", documentId: "doc", sourceRevision: 2 };
  const read = value => resolveNetlistObject(view, value).id;
  assert.equal(read("cell:u"), "cell:u");
  assert.equal(read({ kind: "cell", id: "cell:u" }), "cell:u");
  assert.equal(read({ kind: "cell", name: "cell:u" }), "cell:cell:u");
  assert.equal(read({ objectRef: { kind: "cell", unitId: "T", localId: "net:w" } }), "cell:net:w");
  assert.equal(read("net:w"), "net:w");
  assert.equal(read({ kind: "net", name: "net:w" }), "net:net:w");
  const state = createAppState();
  Object.assign(state.compare, { leftModuleName: "T", active: true, fullGraphs: { left: graph } });
  const bridge = createCompareViewSessionBridge({ state, getDocumentId: () => "doc" });
  assert.equal(bridge.objectRef("left", "cell", "cell:u").localId, "cell:u");
  assert.throws(() => read({ kind: "net", name: "net:w", sourceRevision: 1 }), { code: "STALE_REFERENCE" });
});

test("Compare search waits for a visible committed target and propagates cancellation", async () => {
  const full = buildSchematicGraph(parseVerilog(source).modules[0]);
  const empty = { nodes: [], edges: [] };
  const view = { compare: true, side: "left", moduleName: "A", graph: empty, full };
  const completion = createRemoteRenderCompletion();
  let next, starts = 0;
  const execute = createNavigationCommands({ read: () => view, renderCompletion: completion,
    domainWorkbench: { navigation: { read: () => null } },
    actions: { acceptsCompareSearch: () => true, activateSearchResult(hit) {
      starts++;
      assert.equal(hit.side, "left");
      const completionCallbacks = completion.callbacks({});
      queueMicrotask(() => next(completionCallbacks));
    } } });
  const hit = { id: "id", side: "A", moduleName: "A", target: { kind: "cell", name: "B:u" } };
  const open = () => execute({ name: "search open", args: [hit], opts: {} });
  hit.outsidePath = true;
  await assert.rejects(open(), { code: "OUTSIDE_PATH" });
  assert.equal(starts, 0);
  hit.outsidePath = false;
  next = callbacks => callbacks.onCancelled();
  await assert.rejects(open(), { name: "AbortError" });
  next = callbacks => callbacks.onRendered();
  await assert.rejects(open(), { code: "OBJECT_NOT_VISIBLE" });
  next = callbacks => { view.graph = full; view.selected = "cell:B:u"; callbacks.onRendered(); };
  assert.equal((await open()).selection.id, "cell:B:u");
  assert.equal(starts, 3);
});
