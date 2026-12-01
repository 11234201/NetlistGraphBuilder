import assert from "node:assert/strict";
import test from "node:test";
import { netlistFeature } from "../../src/domains/netlist/netlist_feature.js";
import { netlistPathIndex, netPathKey } from "../../src/domains/netlist/show_path.js";
import { sourceIndex } from "../../src/domains/netlist/reconvergence_scope.js";

const query = (starts, ends) => ({ enabled: true, starts, ends });
const pin = (cell, name) => JSON.stringify(["pin", "cell:" + cell, name]);

function build(statements, showAliases, reversed = false, overrides = { G: { Y: "unknown" } }) {
  const doc = netlistFeature.importSource({ text: `module top(input a,input b,output z,output clean);
    wire t,u; ${(reversed ? [...statements].reverse() : statements).join("\n")} endmodule` });
  return netlistFeature.queryView(doc, { unitId: "top" }, {
    showAliases, graphOverrides: { cellPinDirections: overrides }
  }).fullGraph;
}

function summary(path) {
  return { status: path.status, reasons: path.reasons, diagnostics: path.boundaryDiagnostics,
    ends: path.ends.map((row) => [row.label, row.reachable, row.min, row.max, row.toTarget]),
    nodes: [...path.nodeIds].filter((id) => !id.startsWith("assign:")).sort() };
}

test("cell and implicit alias sources preserve direction coverage with visible, folded and permuted assigns", () => {
  for (const kind of ["cell", "implicit"]) {
    const statements = ["BUF G(.A(a),.Y(z));", "assign u=t;", "assign z=u;", "BUF V(.A(a),.Y(clean));"];
    if (kind === "cell") statements.push("BUF K(.A(b),.Y(t));");
    let expected;
    for (const showAliases of [false, true]) for (const reversed of [false, true]) {
      const full = build(statements, showAliases, reversed), before = structuredClone(full);
      const source = sourceIndex(full);
      if (showAliases) {
        const physical = full.nodes.find((node) => kind === "cell" ? node.id === "cell:K" : node.kind === "implicit" && node.ref?.name === "t");
        assert.ok(physical);
        for (const node of full.nodes.filter((node) => node.kind === "assign")) {
          assert.equal(source.aliasDrivers.get(node.id).sourceId, physical.id);
        }
      }
      const variants = [full, { ...full, nodes: [...full.nodes].reverse(), edges: [...full.edges].reverse() }];
      for (const graph of variants) {
        const index = netlistPathIndex(graph);
        const paths = [query(["input:a"], ["output:z"]), query([], ["output:z"])]
          .map((value) => index.query(value));
        for (const path of paths) {
          assert.equal(path.status, "partial");
          assert.ok(path.reasons.includes("ambiguous-pin-direction"));
          assert.ok(path.boundaryDiagnostics.some((row) => row.nodeId === "cell:G" && row.pin === "Y"));
        }
        assert.equal(paths[0].nodeIds.size, 0, "coverage cannot invent a real G.Y output connection");
        assert.equal(paths[0].edgeIds.size, 0);
        const actual = paths.map(summary);
        expected ||= actual;
        assert.deepEqual(actual, expected, "alias presentation and input order must not change coverage or levels");
        const clean = index.query(query(["input:a"], ["output:clean"]));
        assert.equal(clean.status, "complete");
        assert.deepEqual(clean.boundaryDiagnostics, []);
        assert.deepEqual(clean.starts[0].toTarget, { min: 1, max: 1 });
      }
      assert.deepEqual(full, before, "source resolution and coverage must not mutate the graph");
    }
  }
});

test("visible primary-input aliases do not turn an unknown load into a reverse driver", () => {
  const statements = ["assign t=a;", "assign u=t;", "AND2 G(.A(u),.B(b),.Y(z));", "BUF V(.A(u),.Y(clean));"];
  for (const showAliases of [false, true]) for (const reversed of [false, true]) {
    const full = build(statements, showAliases, reversed, { G: { A: "unknown" } }), before = structuredClone(full);
    const source = sourceIndex(full);
    if (showAliases) for (const node of full.nodes.filter((node) => node.kind === "assign")) {
      assert.equal(source.aliasDrivers.get(node.id).sourceId, "input:a");
    }
    for (const graph of [full, { ...full, nodes: [...full.nodes].reverse(), edges: [...full.edges].reverse() }]) {
      const index = netlistPathIndex(graph);
      for (const start of ["input:a", netPathKey("u")]) {
        const clean = index.query(query([start], ["output:clean"]));
        assert.equal(clean.status, "complete");
        assert.deepEqual(clean.reasons, []);
        assert.deepEqual(clean.boundaryDiagnostics, []);
        assert.deepEqual(clean.starts[0].toTarget, { min: 1, max: 1 });
      }
      const affected = index.query(query(["input:a"], ["output:z"]));
      assert.equal(affected.status, "partial");
      assert.ok(affected.reasons.includes("ambiguous-pin-direction"));
      const stop = index.query(query(["input:b"], [pin("G", "B")]));
      assert.equal(stop.status, "complete");
      assert.equal(stop.ends[0].max, 0);
      assert.deepEqual(stop.boundaryDiagnostics, []);
    }
    assert.deepEqual(full, before);
  }
});

test("aliases with multiple physical drivers retain unresolved terminal coverage without inventing a unique source", () => {
  const statements = ["BUF G(.A(a),.Y(z));", "BUF K(.A(b),.Y(t));", "BUF P(.A(b),.Y(t));",
    "assign u=t;", "assign z=u;", "BUF V(.A(a),.Y(clean));"];
  let expected;
  for (const showAliases of [false, true]) for (const reversed of [false, true]) {
    const full = build(statements, showAliases, reversed), before = structuredClone(full);
    if (showAliases) {
      const source = sourceIndex(full);
      assert.ok(full.nodes.filter((node) => node.kind === "assign").every((node) => !source.aliasDrivers.has(node.id)),
        "multiple drivers must not be assigned a fabricated unique physical source");
    }
    for (const graph of [full, { ...full, nodes: [...full.nodes].reverse(), edges: [...full.edges].reverse() }]) {
      const index = netlistPathIndex(graph);
      const paths = [query(["input:a"], ["output:z"]), query([], ["output:z"])]
        .map((value) => index.query(value));
      for (const path of paths) {
        assert.equal(path.status, "partial");
        assert.ok(path.reasons.includes("ambiguous-pin-direction"));
        assert.ok(path.reasons.includes("multiple-drivers"));
        assert.ok(path.boundaryDiagnostics.some((row) => row.nodeId === "cell:G" && row.pin === "Y"));
      }
      assert.equal(paths[0].nodeIds.size, 0);
      assert.equal(paths[0].edgeIds.size, 0);
      const actual = paths.map(summary);
      expected ||= actual;
      assert.deepEqual(actual, expected);
      const clean = index.query(query(["input:a"], ["output:clean"]));
      assert.equal(clean.status, "complete");
      assert.deepEqual(clean.boundaryDiagnostics, []);
      assert.deepEqual(clean.starts[0].toTarget, { min: 1, max: 1 });
    }
    assert.deepEqual(full, before);
  }
});

test("constant-net coverage stays local to the named net instead of the shared literal value", () => {
  const statements = ["BUF G(.A(a),.Y(z));", "assign t=1'b0;", "assign u=t;", "assign z=u;", "assign clean=1'b0;"];
  let expected;
  for (const showAliases of [false, true]) for (const reversed of [false, true]) {
    const full = build(statements, showAliases, reversed), before = structuredClone(full);
    assert.equal(full.nodes.filter((node) => node.kind === "constant").length, 1);
    for (const graph of [full, { ...full, nodes: [...full.nodes].reverse(), edges: [...full.edges].reverse() }]) {
      const index = netlistPathIndex(graph);
      const paths = [query(["input:a"], ["output:z"]), query([], ["output:z"])]
        .map((value) => index.query(value));
      for (const path of paths) {
        assert.equal(path.status, "partial");
        assert.deepEqual(path.reasons, ["ambiguous-pin-direction"]);
        assert.ok(path.boundaryDiagnostics.some((row) => row.nodeId === "cell:G" && row.pin === "Y"));
      }
      assert.equal(paths[0].nodeIds.size, 0, "coverage does not create a real connection from G.Y");
      assert.equal(paths[0].edgeIds.size, 0);
      const actual = paths.map(summary);
      expected ||= actual;
      assert.deepEqual(actual, expected);
      const unrelated = index.query(query(["input:a"], ["output:clean"]));
      assert.equal(unrelated.status, "no-path");
      assert.deepEqual(unrelated.reasons, []);
      assert.deepEqual(unrelated.boundaryDiagnostics, []);
      const clean = index.query(query([], ["output:clean"]));
      assert.equal(clean.status, "complete");
      assert.deepEqual(clean.boundaryDiagnostics, []);
      assert.deepEqual(clean.starts.map((row) => row.toTarget), [{ min: 0, max: 0 }]);
      assert.deepEqual([clean.ends[0].min, clean.ends[0].max], [0, 0]);
      for (const starts of [[], ["input:a"]]) {
        const net = index.query(query(starts, [netPathKey("z")]));
        assert.equal(net.status, "partial");
        assert.ok(net.reasons.includes("ambiguous-pin-direction"));
      }
      const cleanNet = index.query(query([], [netPathKey("clean")]));
      assert.equal(cleanNet.status, "complete");
      assert.deepEqual(cleanNet.reasons, []);
    }
    assert.deepEqual(full, before);
  }
});
