import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { sampleNetlist } from "../../src/app/sampleNetlist.js";
import { sampleTiming } from "../../src/app/sampleTiming.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseTimingLog } from "../../src/timing/timingParser.js";
import { annotateGraphTiming } from "../../src/timing/timingAnnotation.js";

test("offline samples and test copy remain identical to documented examples", async () => {
  const [netlist, fixture, timing] = await Promise.all([
    readFile(new URL("../../examples/two_equivalent_style_modules.v", import.meta.url), "utf8"),
    readFile(new URL("../fixtures/two_equivalent_style_modules.v", import.meta.url), "utf8"),
    readFile(new URL("../../examples/compare_demo_timing.txt", import.meta.url), "utf8")
  ]);
  assert.equal(sampleNetlist, netlist);
  assert.equal(fixture, netlist);
  assert.equal(sampleTiming, timing);
});

test("each demo timing scope annotates its own module without source mutation", () => {
  const design = parseVerilog(sampleNetlist);
  const original = JSON.stringify(design);
  const timing = parseTimingLog(sampleTiming);
  assert.equal(design.diagnostics.length, 0);
  assert.deepEqual(Object.keys(timing.scopes).sort(), design.modules.map((module) => module.name).sort());
  for (const module of design.modules) {
    const graph = buildSchematicGraph(module);
    const annotated = annotateGraphTiming(graph, timing);
    assert.deepEqual(graph.diagnostics, []);
    assert.ok(annotated.nodes.some((node) => node.timing));
    assert.equal(annotated.timingSummary.unmatchedRecordCount, 0);
    assert.equal(annotated.timingSummary.matchedRecordCount, timing.scopes[module.name].length);
    assert.ok(graph.nodes.every((node) => !node.timing));
  }
  assert.equal(JSON.stringify(design), original);
});
