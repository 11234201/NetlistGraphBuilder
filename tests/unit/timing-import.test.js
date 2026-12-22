import assert from "node:assert/strict";
import test from "node:test";
import { importTimingSource, mergeImportedTiming } from "../../src/domains/netlist/timing_import.js";
import { parseTimingLog, TIMING_PATH_LIMITS } from "../../src/timing/timingParser.js";
import { serializeWorkerError } from "../../src/foundation/worker_error.js";

test("mixed timing diagnostics keep original tabular and CSV locations without invalid source text", () => {
  const source = [
    "@module top", "  @! private_marker line", "@private_marker", " @stage   private_marker",
    "point at rt slack", "good/Y 1 3 2", "  bad/Y 1  private_marker 0", "private_marker",
    ' "bad pin", 1,  "private_marker", 0', "  \\hier /Y 1 private_marker 0"
  ].join("\r\n");
  const {timing} = importTimingSource(source);
  assert.equal(timing.stage, "post_map");
  assert.deepEqual(timing.records.map(item => [item.point, item.slack]), [["good/Y", 2]]);
  assert.deepEqual(timing.diagnostics.map(({code,line,column,field}) => [code,line,column,field]), [
    ["invalid-directive",2,3,undefined], ["unknown-directive",3,1,undefined], ["unknown-stage",4,11,undefined],
    ["invalid-number",7,12,"rt"], ["incomplete-row",8,1,undefined], ["invalid-number",9,17,"rt"],
    ["invalid-number",10,14,"rt"]
  ]);
  assert.doesNotMatch(JSON.stringify(timing), /private_marker/);
});

test("wholly invalid timing reports keep a scoped location and never copy invalid values into errors", () => {
  for (const [source, code, line, column] of [
    ["@module top\n  @unit   private_marker", "unknown-unit", 2, 11],
    ["@module top\n@! private_marker", "invalid-directive", 2, 1],
    ["@module top\npoint at rt slack\nu/Z private_marker 1 0", "invalid-number", 3, 5],
    ['{"module":"top","points":{"u/Z":{"at":"private_marker"}}}', "invalid-number", null, undefined]
  ]) {
    assert.throws(() => importTimingSource(source, {name:"bad.rpt"}), error => {
      const snapshot = serializeWorkerError(error);
      assert.doesNotMatch(JSON.stringify(snapshot), /private_marker/);
      if (line !== null) assert.deepEqual([snapshot.line, snapshot.column], [line, column]);
      const item = snapshot.diagnostic.diagnosticExamples[0];
      assert.deepEqual([item.code, item.fileName, item.line, item.column], [code, "bad.rpt", line, column]);
      return true;
    });
  }
});

test("timing import validates input and returns an immutable application result", () => {
  const source = "@module top\npoint at rt slack\nu0/A 1.0 0.1 -0.2";
  const imported = importTimingSource(source, { name: "run.log" });
  assert.equal(imported.source.name, "run.log");
  assert.equal(imported.source.size, source.length);
  assert.equal(imported.summary.recordCount, 1);
  assert.equal(imported.summary.instanceCount, 1);
  assert.equal(imported.summary.format, "tabular");
  assert.equal(Object.isFrozen(imported), true);
  assert.throws(() => importTimingSource(new Uint8Array()), /must be text/);
  assert.throws(() => importTimingSource("unrecognized"), /no timing scope/);
});

test("JSON can import ordered critical paths without point records", () => {
  const escaped = "top/u_stage/\\u\\/pipe /Z";
  const source = JSON.stringify({ module: "top", stage: "post_layout", unit: "ps", paths: [
    { id: "setup-1", label: "Worst setup", starts: ["top/in"], through: [escaped, "top/u_ff/D", escaped],
      ends: ["top/out"], slack: -30 },
    { starts: ["other/in"], ends: ["other/out"], rootModuleName: "other" }
  ] });
  const { timing, summary } = importTimingSource(source, { name: "critical.json" });
  assert.equal(timing.unit, "ps");
  assert.equal(timing.stage, "post_layout");
  assert.equal(summary.recordCount, 0);
  assert.equal(summary.pathCount, 2);
  assert.equal(summary.scopeCount, 2);
  assert.deepEqual(timing.paths, [
    { id: "setup-1", label: "Worst setup", starts: ["top/in"], through: [escaped, "top/u_ff/D", escaped],
      ends: ["top/out"], rootModuleName: "top", slack: -30, fileName: "critical.json" },
    { id: "path-2", label: "path-2", starts: ["other/in"], through: [], ends: ["other/out"],
      rootModuleName: "other", slack: null, fileName: "critical.json" }
  ]);
});

test("merged timing paths keep their source, order and unit-correct slack", () => {
  const makeReport = (unit, slack, suffix) => importTimingSource(JSON.stringify({
    unit, module: "top", paths: [{ id: "setup", starts: ["top/in"], ends: [`top/${suffix}`], slack }],
    points: { in: { at: 1, rt: 2, slack: 1 } }
  }), { name: `${suffix}.json` }).timing;
  const first = makeReport("ns", -0.02, "a"), second = makeReport("ps", -45, "b");
  const before = structuredClone(second.paths);
  const merged = mergeImportedTiming(first, second);
  assert.deepEqual(merged.paths.map(({ id, fileName, slack }) => [id, fileName, slack]),
    [["setup", "a.json", -0.02], ["setup#2", "b.json", -0.045]]);
  assert.equal(merged.pathCount, 2);
  assert.equal(merged.recordCount, 2);
  assert.equal(merged.unit, "ns");
  assert.deepEqual(second.paths, before);
});

test("unscoped timing paths stay unscoped when point records name another module", () => {
  const { timing } = importTimingSource(JSON.stringify({
    modules: { other: { points: { pin: [0, 1, 1] } } },
    paths: [{ starts: ["top/in"], ends: ["top/out"] }]
  }));
  assert.equal(timing.module, "other");
  assert.equal(timing.paths[0].rootModuleName, null);
});

test("merged path limits and non-finite unit conversions produce bounded warnings", () => {
  const makeReport = (unit, slack, name) => importTimingSource(JSON.stringify({
    unit, module: "top", paths: Array.from({ length: 300 }, (_, index) =>
      ({ id: name + index, starts: ["top/in"], ends: ["top/out"], ...(index === 0 && { slack }) }))
  }), { name: name + ".json" }).timing;
  const merged = mergeImportedTiming(makeReport("ps", 0, "a"), makeReport("ns", 1e308, "b"));
  assert.equal(merged.pathCount, TIMING_PATH_LIMITS.maximumPaths);
  assert.equal(merged.paths.find(path => path.id === "b0").slack, null);
  assert.deepEqual(merged.diagnostics.map(({ code, fileName }) => [code, fileName]), [
    ["invalid-timing-path-slack", "b.json"], ["timing-path-limit", "b.json"]
  ]);
});

test("invalid and over-budget path entries produce scoped import warnings", () => {
  const valid = { starts: ["top/in"], ends: ["top/out"] };
  const dataset = parseTimingLog(JSON.stringify({ module: "top", paths: [
    { starts: [], ends: ["top/out"] },
    { ...valid, id: "known", slack: "large-invalid-value", rootModuleName: "scope" },
    { ...valid, id: "known" },
    ...Array.from({ length: TIMING_PATH_LIMITS.maximumPaths }, () => valid)
  ] }));
  assert.equal(dataset.pathCount, TIMING_PATH_LIMITS.maximumPaths - 1);
  assert.deepEqual(dataset.paths.slice(0, 2).map(({ id, slack }) => [id, slack]), [["known", null], ["known#2", null]]);
  assert.deepEqual(dataset.diagnostics.map(({ code, pathIndex, field, module }) => [code, pathIndex, field, module]), [
    ["timing-path-limit", TIMING_PATH_LIMITS.maximumPaths + 1, "paths", "top"],
    ["invalid-timing-path", 1, "starts", "top"],
    ["invalid-timing-path-slack", 2, "slack", "scope"],
    ["duplicate-timing-path-id", 3, "id", "top"]
  ]);
  assert.throws(() => importTimingSource(JSON.stringify({ module: "top", paths: [
    { ...valid, through: [{ pin: "top/in" }] }
  ] }), { name: "invalid.json" }), error => {
    const [diagnostic] = error.diagnostic.diagnosticExamples;
    return error.diagnostic.pathCount === 0 && diagnostic.code === "invalid-timing-path" &&
      diagnostic.fileName === "invalid.json" && diagnostic.scope === "top" &&
      diagnostic.field === "through" && diagnostic.pathIndex === 1;
  });
});

test("unit directives apply to subsequent records within a multi-module timing file", () => {
  for (const [first, second, scale] of [["ns", "ps", 0.001], ["ps", "ns", 1000]]) {
    const fileName = "scopes.txt";
    const source = [
      "@module left", "@unit " + first, "point at rt slack delay slew", "u/Y 1 2 - - 3",
      "@module right", "@unit " + second, "v/Y 250 750 - 40 30"
    ].join("\n");
    const { timing } = importTimingSource(source, { name: fileName });
    assert.equal(timing.unit, first);
    assert.deepEqual(timing.scopes.left.map(({ at, rt, slack, delay, slew }) => [at, rt, slack, delay, slew]),
      [[1, 2, 1, null, 3]]);
    const [record] = timing.scopes.right;
    assert.deepEqual([record.at, record.rt, record.slack, record.delay, record.slew],
      [250, 750, 500, 40, 30].map((value) => value * scale));
    assert.equal(record.slackDerived, true);
    assert.equal(record.fileName, fileName);
    assert.equal(record.line, 7);
    assert.throws(() => importTimingSource(source + "\n@unit ticks", { name: fileName }), (error) => {
      const [diagnostic] = error.diagnostic.diagnosticExamples;
      return diagnostic.code === "unknown-unit" && diagnostic.fileName === fileName &&
        diagnostic.line === 8 && diagnostic.scope === "right";
    });
  }
});
