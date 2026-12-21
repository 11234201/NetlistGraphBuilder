import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { findReferencedModule } from "../../src/app/moduleNavigation.js";
import { parseTimingLog } from "../../src/timing/timingParser.js";
import {
  detectQuickInputKind,
  getQuickInputPriority,
  planAigLevelBatch
} from "../../src/app/quickInput.js";

test("quick input recognizes files and pasted content", () => {
  const netlist = "module top(input a, output y); assign y = a; endmodule";
  const golden = JSON.stringify({ kind: "netlist-layout-golden" });
  const timing = "@module top\npoint at rt slack\nu0/A 1.0 0.1 -0.2";
  const timingJson = JSON.stringify({
    version: "1.0",
    stage: "post_map",
    points: { "u0/A": [1.0, 0.1, -0.2] }
  });

  assert.equal(detectQuickInputKind("ignored", { name: "design.v" }), "netlist");
  assert.equal(detectQuickInputKind(golden, { name: "layout.json" }), "golden");
  assert.equal(detectQuickInputKind("ignored", { name: "timing.log" }), "timing");
  assert.equal(detectQuickInputKind("ignored", { name: "timing.csv" }), "timing");
  assert.equal(detectQuickInputKind(netlist), "netlist");
  assert.equal(detectQuickInputKind(golden), "golden");
  assert.equal(detectQuickInputKind(timing), "timing");
  assert.equal(detectQuickInputKind("u0/A 0.45 0.10 -0.35"), "timing");
  assert.equal(detectQuickInputKind(timingJson), "timing");
  assert.equal(detectQuickInputKind(timingJson, { name: "report.json" }), "timing");
  assert.equal(detectQuickInputKind(timing, { preferredKind: "netlist" }), "netlist");
  assert.throws(() => detectQuickInputKind("plain notes"), /not recognized/);
});

test("AIG files and clipboard text recognize BLIF and ABC DOT without a filename", () => {
  for (const name of ["design.blif", "DESIGN.BLIF", "graph.dot"]) {
    assert.equal(detectQuickInputKind("", { name }), "aig");
  }
  for (const source of ["#\n.model netlist", "\ufeff# header\r\n.model netlist\r\n.inputs n0\r\n.outputs n1",
    "// ABC\ndigraph G {", "/* ABC */ strict digraph {", ".model netlist\n.names Const0"]) {
    assert.equal(detectQuickInputKind(source), "aig");
    assert.equal(detectQuickInputKind(source, { name: "pasted.txt" }), "aig");
  }
  assert.equal(detectQuickInputKind("", { preferredKind: "aig" }), "aig");
  assert.equal(getQuickInputPriority("aig"), getQuickInputPriority("netlist"));
});

test("JSON classification uses root fields and decoded keys instead of nested names", () => {
  for (const points of [
    { "netlist-layout-golden": [1, 2, 1] },
    { "netlist-cell-config": [1, 2, 1] }
  ]) {
    assert.equal(detectQuickInputKind(JSON.stringify({ points })), "timing");
    assert.equal(detectQuickInputKind(JSON.stringify({ modules: { top: { points } } })), "timing");
  }
  assert.equal(detectQuickInputKind('{"po\\u0069nts":{"u/Y":[1,2,1]}}'), "timing");
  for (const value of [
    { metadata: { points: { "u/Y": [1, 2, 1] } } },
    { metadata: { modules: {} } },
    { points: [], modules: null },
    { kind: "netlist-layout-golden", points: {} },
    { kind: "netlist-cell-config", modules: {} }
  ]) assert.equal(detectQuickInputKind(JSON.stringify(value)), "golden");
});

test("automatic JSON classification requires complete valid content", () => {
  assert.throws(() => detectQuickInputKind("", { name: "timing.json" }));
  assert.throws(() => detectQuickInputKind('{"points": {}} trailing', { name: "timing.json" }));
  assert.throws(() => detectQuickInputKind('{"points": {}'));
  assert.equal(detectQuickInputKind("", { name: "timing.json", preferredKind: "timing" }), "timing");
});

test("multi-file quick input orders netlist before timing and Golden", () => {
  assert.ok(getQuickInputPriority("netlist") < getQuickInputPriority("timing"));
  assert.ok(getQuickInputPriority("timing") < getQuickInputPriority("golden"));
});

test("Level headers in generic tables and paste distinguish AIG levels from timing", () => {
  for (const name of [undefined, "report.CSV", "report.tsv", "report.txt"]) {
    assert.equal(detectQuickInputKind('\uFEFF# generated\n\nrt_level,point,kind\n4,y,po', { name }), "level");
    assert.equal(detectQuickInputKind('"point", "at_level" kind\ny, 3 pi', { name }), "level");
    assert.equal(detectQuickInputKind('point at rt slack\ny 3 4 1', { name }), "timing");
  }
  assert.equal(detectQuickInputKind('point at rt slack\ny 3 4 1', { name: 'g.LEVEL' }), "level");
  assert.equal(detectQuickInputKind('a 3', { preferredKind: 'level' }), "level");
  assert.throws(() => detectQuickInputKind('a 3'), /not recognized/);
});

test("CI tables classify as Level for every generic ingress and preserve exact header spelling", () => {
  const headers = [
    'ci,oldCiLv,newCiLv,remark',
    '"ci","note, with comma","newCiLv","quoted ""heading"""',
    'ci\toldCiLv\tnewCiLv\tscore',
    'ci oldCiLv score newCiLv',
    'ci newCiLv\tremark', 'ci\tnewCiLv remark', 'ci "newCiLv"\tremark',
    'ci "note, with comma"\tnewCiLv remark',
    'CI,newCiLv', 'point,newCiLv', 'input,newCiLv,score',
    'input, newCiLv, score', 'ci, 1, 2, 3, 4, 5, newCiLv',
    'ci,1,2,3,4,5,newCiLv',
    'ci,newCiLv,newCiLv', 'ci,score', 'ci,newcilv', 'ci,"comment newCiLv"', 'ci,"note,newCiLv"'
  ];
  for (const header of headers) {
    for (const name of [undefined, "inputs.csv", "inputs.tsv", "inputs.txt", "inputs.level"]) {
      assert.equal(detectQuickInputKind(`\uFEFF# input offsets\r\n\r\n${header}\r\nn10,2,5,ok`, {name}), "level");
    }
  }
  for (const header of ['ci,3', 'newCiLv,3']) {
    assert.equal(detectQuickInputKind(`${header}\nn10,5`, {name:"inputs.csv"}), "timing", header);
  }
});

test("headerless Timing rows named ci keep numeric and missing values in the Timing domain", () => {
  const examples = ["ci 3 4 1", "ci,0.3,0.4,0.1", 'ci, "0.3", 0.4, 0.1', "ci\t0.3\t-\t-", "ci,3,4,1,0.2,0.1,rise,pin",
    'ci, " 0.3 ", "0.4", 0.1', "newCiLv,0.3,0.4,0.1"];
  for (const text of examples) {
    for (const name of [undefined, "report.csv", "report.tsv", "report.txt"]) {
      assert.equal(detectQuickInputKind(text, { name }), "timing", `${name}: ${text}`);
    }
    assert.equal(parseTimingLog(text).recordCount, 1);
    assert.deepEqual(parseTimingLog(text).diagnostics, []);
  }
  for (const text of ["ci,N/A,4,-", "ci,0.3", "ci,+3e-2,null,none"]) {
    assert.equal(detectQuickInputKind(text, { name: "report.csv" }), "timing", text);
    assert.equal(parseTimingLog(text).recordCount, 1);
  }
});

test("quoted Timing cells stay intact when distinguishing Level from Timing in files and paste", () => {
  for (const text of [
    'point,at,rt,"annotation newCiLv"\nx20,3,4,note',
    'point, at, rt, "annotation newCiLv"\nx20, 3, 4, note',
    'point\tat\trt\t"annotation,newCiLv"\nx20\t3\t4\tnote',
    'point, at, rt, "annotation at_level text"\nx20, 3, 4, note',
    'point, at, rt, annotation at_level text\nx20, 3, 4, note',
    '"point", "at", "rt"\n"x20", "3", "4"'
  ]) {
    for (const name of [undefined, "report.csv", "report.txt"]) {
      assert.equal(detectQuickInputKind(text, { name }), "timing", text);
    }
    assert.equal(parseTimingLog(text).recordCount, 1);
  }
});

test("AIG Level pairs resolve independently of order and reject multiple possible targets", () => {
  const entry = (kind, name) => ({ kind, name });
  const a = entry('aig','core.blif'), b = entry('aig','test.dot');
  const levelA = entry('level','core.csv'), levelB = entry('level','extra.level');
  for (const entries of [[a,levelB,b,levelA],[levelA,b,levelB,a]]) {
    const plan = planAigLevelBatch(entries);
    assert.equal(plan.levelForAig.get(a), levelA);
    assert.equal(plan.levelForAig.get(b), levelB);
    assert.deepEqual(plan.attachedLevels, new Set([levelA,levelB]));
  }
  for (const entries of [[a,b,levelB], [levelA,levelB], [a,levelA,levelB], [levelB,entry('netlist','net.v')]]) {
    assert.throws(() => planAigLevelBatch(entries), {code:'AMBIGUOUS_LEVEL_TARGET'});
  }
  assert.equal(planAigLevelBatch([levelA]).attachedLevels.size, 0);
});

test("content classification handles long comment headers without backtracking", () => {
  // Isolate the synchronous classifier so a regression cannot hang the test runner.
  const moduleUrl = new URL("../../src/app/quickInput.js", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { detectQuickInputKind } from ${JSON.stringify(moduleUrl)};
    const header = '/* comment */'.repeat(10000) + '\\n';
    process.stdout.write(detectQuickInputKind(header + 'module top; endmodule'));
  `], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "netlist");
});

test("Liberty classification skips comment trivia without consuming identifiers", () => {
  for (const source of [
    "/* first */ // second\r\nlibrary(x){}",
    "library /* name follows */ (x){}",
    "library// name follows\n(x){}"
  ]) assert.equal(detectQuickInputKind(source), "liberty");
  for (const source of ["librarySuffix(x){}", "/* unterminated library(x){}", "library /* unterminated"])
    assert.throws(() => detectQuickInputKind(source), /not recognized/);
});

test("submodule navigation resolves only referenced definitions", () => {
  const leaf = { name: "leaf", displayName: "leaf" };
  const design = { modules: [{ name: "top" }, leaf] };

  assert.equal(findReferencedModule(design, { referencedModuleName: "leaf" }), leaf);
  assert.equal(findReferencedModule(design, { referencedModuleName: "missing" }), null);
  assert.equal(findReferencedModule(design, { gateKind: "BUF" }), null);
});
