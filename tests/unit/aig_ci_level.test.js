import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { applyAigLevelFile } from "../../src/domains/aig/aig_level.js";
import { isAigCiLevelText, readAigCiLevelRows } from "../../src/domains/aig/aig_ci_level_text.js";
import { AIG_IMPORT_LIMITS } from "../../src/domains/aig/aig_diagnostics.js";
import { projectAigDot } from "../../src/domains/aig/aig_projection.js";
import { detectQuickInputKind } from "../../src/app/quickInput.js";
import { splitDelimitedHeader } from "../../src/foundation/delimited_fields.js";

const fixture = name => readFileSync(new URL(`../fixtures/aig/${name}`, import.meta.url), "utf8");
const source = fixture("ci_metadata.blif");
const table = fixture("ci_metadata.csv");
const file = text => ({ name: "inputs.csv", text });
const original = () => importAigSource(source, { format: "blif", name: "ci_metadata.blif" });
const apply = (imported, text) => applyAigLevelFile(imported, file(text));
const node = (imported, name, kind = "pi") => imported.model.nodes.find(candidate =>
  candidate.kind === kind && candidate.sourceRefs.some(ref => ref.id === name && !ref.alias && !ref.generatedFor));
const rows = text => [...readAigCiLevelRows(file(text))];

test("CI tables bind mixed complete source names and propagate only newCiLv", () => {
  const base = original();
  const result = apply(base, table);
  assert.deepEqual(result.levelFile, { name: "inputs.csv", pointCount: 4 });
  assert.deepEqual(["n10", "x20", "node_30", "clk", "30", "n0042"].map(name => node(result, name).level), [5, 3, 2, 0, 0, 0]);
  assert.equal(node(result, "gate40", "and").level, 6);
  assert.equal(node(result, "output50", "and").level, 7);
  assert.equal(node(result, "output50", "po").level, 7);
  assert.equal(result.analysis.depth, 7);
  assert.equal(result.model.hasInputLevelOffsets, true);
  assert.strictEqual(result.model.edges, base.model.edges);
  assert.deepEqual(result.model.nodes.map(item => item.id), base.model.nodes.map(item => item.id));
  assert.equal(node(base, "n10").level, 0);
  assert.equal(node(base, "n10").ciInputData, undefined);
  assert.equal(result.model.nodes.some(item => item.levelReport), false);
  const data = node(result, "x20").ciInputData;
  assert.deepEqual(data, { ci: "x20", newCiLv: 3, sourceName: "inputs.csv", line: 3,
    fields: [ ["ci", "x20"], ["oldCiLv", "1"], ["newCiLv", "3"], ["score", "1.20"],
      ["remark", "normal input"], ["at_level", "999"], ["rt", "0"], ["slack", "123"] ].map(([name, value]) => ({ name, value })) });
  assert.ok(Object.isFrozen(data) && Object.isFrozen(data.fields) && Object.isFrozen(data.fields[0]));
  assert.equal(node(result, "gate40", "and").ciInputData, undefined);
});

test("CI identity ignores displayed suffixes, normalized IDs, mapped names and folded aliases", () => {
  const base = original();
  const result = apply(base, "ci,newCiLv\nnode_30,5\n30,2\nn1,7\nn0042,3\nn42,4");
  assert.equal(node(result, "node_30").level, 5);
  assert.equal(node(result, "30").level, 2);
  assert.equal(node(result, "n0042").level, 3);
  assert.equal(node(result, "n42").level, 4);
  assert.notEqual(node(result, "n1").id, "n1");
  assert.equal(node(result, "n1").level, 7);
  assert.equal(node(result, "clk").id, "n1");
  assert.equal(node(result, "clk").level, 0);
  for (const name of ["mapped_ci", "alias30", "output50", "gate40", "NODE_30", "n3"]) {
    assert.throws(() => apply(base, `ci,newCiLv\n${name},2`), error => {
      assert.equal(error.code, "aig.level-unknown-point", name);
      assert.equal(error.diagnostic.objectId, name);
      assert.equal(error.diagnostic.line, 2);
      assert.equal(error.diagnostic.column, 1);
      return true;
    });
  }
  const withoutNumber = importAigSource(".model exact\n.inputs node_30 b\n.outputs y\n.names node_30 b y\n11 1\n.end", { format: "blif" });
  assert.throws(() => apply(withoutNumber, "ci,newCiLv\n30,2"), { code: "aig.level-unknown-point" });
});

test("CSV, TSV and whitespace retain field text, empty cells, quotes and arbitrary column order", () => {
  const [csv] = rows('\uFEFF# comment\r\n\r\n"ci","note,field",empty,tail,newCiLv\r\nnode_30," said ""go"" ",,,+0005\r\n');
  assert.equal(csv.line, 4);
  assert.equal(csv.newCiLv, 5);
  assert.deepEqual(csv.fields.map(field => field.value), ["node_30", ' said "go" ', "", "", "+0005"]);
  const [tsv] = rows('ci\t"meta,comma"\tnewCiLv\tend\nn10\t" spaced value "\t2\t');
  assert.deepEqual(tsv.fields.map(field => field.value), ["n10", " spaced value ", "2", ""]);
  const [space] = rows('ci "meta,comma" newCiLv note\nn10 - 2 "free text"');
  assert.deepEqual(space.fields.map(field => field.value), ["n10", "-", "2", "free text"]);
  const [raw] = rows('ci,newCiLv,raw,empty\nn10,0, 1.20 ,');
  assert.deepEqual(raw.fields.map(field => field.value), ["n10", "0", " 1.20 ", ""]);
});

test("CI tables ignore padding for column names, binding and levels while retaining original cell text", () => {
  const [csv] = rows("ci, at, newCiLv, fixedPin\nn10, 0.229675, 2, some/pin/path");
  assert.equal(csv.newCiLv, 2);
  assert.deepEqual(csv.fields.at(-1), { name: "fixedPin", value: " some/pin/path" });
  for (const separator of [",", "\t"]) {
    const text = [
      [" ci ", " orgCiLv ", ' "newCiLv" ', " fixedPin ", " note ", "empty"],
      [" n10 ", " 99 ", " +002 ", ' " a, ""b"" " ', " free text ", ""],
      ["x20", " 0", ' "3" ', " some/pin/path", "", ""]
    ].map(row => row.join(separator)).join("\r\n");
    assert.equal(isAigCiLevelText(text), true);
    assert.equal(detectQuickInputKind(text, { name: "inputs.csv" }), "level");
    const result = apply(original(), text);
    assert.equal(node(result, "n10").level, 2);
    assert.equal(node(result, "x20").level, 3);
    const data = node(result, "n10").ciInputData;
    assert.equal(data.ci, "n10");
    assert.deepEqual(data.fields.map(field => field.name), ["ci", "orgCiLv", "newCiLv", "fixedPin", "note", "empty"]);
    assert.deepEqual(data.fields.map(field => field.value), [" n10 ", " 99 ", " +002 ", ' a, "b" ', " free text ", ""]);
  }
});

test("padding does not bypass duplicate headings or strict integer validation, and diagnostics point to the token", () => {
  for (const [text, code, line, column] of [
    ["ci,newCiLv,  newCiLv \nn10,2,3", "header", 1, 14],
    ["ci, newCiLv\nn10,  2.5 ", "value", 2, 7],
    ['ci, newCiLv\nn10, " 2 "', "value", 2, 6],
    ['ci, newCiLv, note\nn10, 2, "unfinished', "row", 2, 9]
  ]) {
    assert.throws(() => rows(text), error => {
      assert.equal(error.code, "aig.level-" + code);
      assert.equal(error.diagnostic.file, "inputs.csv");
      assert.equal(error.diagnostic.line, line);
      assert.equal(error.diagnostic.column, column);
      if (code === "row") assert.ok(error.cause instanceof SyntaxError && error.cause.stack);
      return true;
    });
  }
});

test("mixed whitespace follows the selected header mode while genuine TSV preserves spaces and empty fields", () => {
  for (const text of [
    "ci newCiLv\tremark\nn10 3\tvalue",
    "ci\tnewCiLv remark\nn10\t3 value",
    'ci "newCiLv"\tremark\nn10 3\t"free text"',
    'ci "note, with comma"\tnewCiLv remark\nn10 "quoted value"\t3 last'
  ]) {
    assert.equal(detectQuickInputKind(text, { name: "inputs.txt" }), "level");
    assert.equal(isAigCiLevelText(text), true);
    assert.equal(node(apply(original(), text), "n10").level, 3);
  }
  const text = 'ci\tmetadata with spaces\t"note, with comma"\tnewCiLv\tend\nn10\tunquoted text\t\t3\t';
  const [record] = rows(text);
  assert.deepEqual(record.fields.map(field => field.name), ["ci", "metadata with spaces", "note, with comma", "newCiLv", "end"]);
  assert.deepEqual(record.fields.map(field => field.value), ["n10", "unquoted text", "", "3", ""]);
  assert.throws(() => rows('ci "newCiLv\tremark\nn10 3 value'), { code: "aig.level-row" });
  assert.throws(() => splitDelimitedHeader('ci "newCiLv"\tremark',
    { firstColumn: "ci", requiredColumns: ["newCiLv"], maxFields: 2 }), RangeError);
});

test("explicit newCiLv columns reach CI validation even after numeric headings or an incorrect first column", () => {
  const numericHeadings = "ci, 1, 2, 3, 4, 5, newCiLv\nn10, a, b, c, d, e, 3";
  assert.equal(detectQuickInputKind(numericHeadings, { name: "inputs.csv" }), "level");
  assert.equal(isAigCiLevelText(numericHeadings), true);
  assert.equal(node(apply(original(), numericHeadings), "n10").level, 3);
  for (const text of ["CI,newCiLv\nx20,3", "point,newCiLv\nx20,3", "input,newCiLv,score\nx20,3,7"]) {
    assert.equal(detectQuickInputKind(text, { name: "inputs.csv" }), "level");
    assert.equal(isAigCiLevelText(text), true);
    assert.throws(() => apply(original(), text), error => error.code === "aig.level-header" && error.diagnostic.line === 1);
  }
});

test("more than 100 metadata fields and prototype-like headers remain ordered records", () => {
  const names = ["ci", "__proto__", "constructor", ...Array.from({ length: 105 }, (_, index) => "column" + index), "newCiLv"];
  const values = ["n10", "__proto__ value", "constructor value", ...Array.from({ length: 105 }, (_, index) => "1.20e" + index), "2"];
  const result = apply(original(), `${names.join(",")}\n${values.join(",")}`);
  const data = node(result, "n10").ciInputData;
  assert.deepEqual(data.fields.map(field => field.name), names);
  assert.deepEqual(data.fields.map(field => field.value), values);
  assert.equal(Object.getPrototypeOf(data), Object.prototype);
  assert.equal(data.fields.length, 109);
});

test("metadata-only replacements retain analysis and both layout inputs while updating all raw fields", () => {
  const base = original();
  const first = apply(base, table);
  const second = apply(first, table.replace("0.87", "9.99").replace("100,200,-10", "-8,-9,-10"));
  assert.deepEqual(first.analysis, second.analysis);
  for (const viewStyle of ["abc", "standard"]) assert.equal(projectAigDot(first.model, { viewStyle }), projectAigDot(second.model, { viewStyle }));
  assert.equal(node(first, "n10").ciInputData.fields[3].value, "0.87");
  assert.equal(node(second, "n10").ciInputData.fields[3].value, "9.99");
});

test("CI replacement resets omitted seeds, clears legacy reports and keeps source models immutable", () => {
  const old = apply(original(), "point at_level rt_level\nn10 5 9\ngate40 99 100");
  const ci = apply(old, "ci,newCiLv,note\nx20,2,new");
  assert.equal(node(ci, "n10").level, 0);
  assert.equal(node(ci, "n10").levelReport, undefined);
  assert.equal(node(ci, "gate40", "and").levelReport, undefined);
  const legacy = apply(ci, "n10 3");
  assert.equal(node(legacy, "x20").level, 0);
  assert.equal(legacy.model.nodes.some(item => item.ciInputData), false);
  assert.equal(node(ci, "x20").ciInputData.fields[2].value, "new");
  const replaced = apply(ci, "ci,newCiLv,other\nx20,1,replacement");
  assert.deepEqual(node(replaced, "x20").ciInputData.fields.map(field => field.name), ["ci", "newCiLv", "other"]);
  assert.equal(node(old, "n10").levelReport.rt, 9);
});

test("data-row and model-array permutations preserve CI results", () => {
  const base = original();
  const lines = table.trim().split("\n");
  const text = [lines[0], ...lines.slice(1).reverse()].join("\n");
  const first = apply(base, table);
  const second = apply({ ...base, model: { ...base.model,
    nodes: [...base.model.nodes].reverse(), edges: [...base.model.edges].reverse() } }, text);
  const values = imported => new Map(imported.model.nodes.map(item => [item.id, { level: item.level,
    fields: item.ciInputData?.fields, ci: item.ciInputData?.ci }]));
  assert.deepEqual(values(first), values(second));
  assert.equal(first.analysis.depth, second.analysis.depth);
  assert.deepEqual(new Set(first.analysis.criticalEdges), new Set(second.analysis.criticalEdges));
});

test("an ambiguous source CI index fails instead of choosing one graph object", () => {
  const base = original();
  const input = node(base, "x20");
  const ambiguous = { ...base, model: { ...base.model, nodes: base.model.nodes.map(item => item === input
    ? { ...item, sourceRefs: [...item.sourceRefs, { id: "n10", label: "n10", inverted: false }] } : item) } };
  assert.throws(() => apply(ambiguous, "ci,newCiLv\nn10,2"), error => {
    assert.equal(error.code, "aig.level-ambiguous-point");
    assert.equal(error.diagnostic.objectId, "n10");
    assert.equal(error.diagnostic.line, 2);
    return true;
  });
});

test("CI failures report file, line, column and original parser cause without changing the prior model", () => {
  const previous = apply(original(), table);
  for (const [text, code, line] of [
    ["ci,score\nn10,2", "header", 1], ["newCiLv,ci\n2,n10", "header", 1],
    ["ci,newCiLv,newCiLv\nn10,2,3", "header", 1], ["ci,newCiLv,\nn10,2,", "header", 1],
    ['ci,newCiLv," "\nn10,2,empty', "header", 1],
    ["ci,newCiLv,note,note\nn10,2,a,b", "header", 1], ["ci,newCiLv\n", "row", 1],
    ["ci,newCiLv\nn10", "row", 2], ["ci,newCiLv\n,2", "row", 2],
    ["ci,newCiLv,note\nn10,2,a\nn10,2,b", "duplicate-ci", 3],
    ...["", "-", "-0", "-2", "2.5", "1e2", "0x2", "9007199254740992"].map(value => [`ci,newCiLv\nn10,${value}`, "value", 2]),
    ['ci,newCiLv,note\nn10,2,"unclosed', "row", 2],
    ['ci,newCiLv,note\nn10,2,"closed"junk', "row", 2],
    ["ci,newCiLv\nn10,9007199254740991", "overflow", 2]
  ]) {
    assert.throws(() => apply(previous, text), error => {
      assert.equal(error.code, "aig.level-" + code, text);
      assert.equal(error.diagnostic.file, "inputs.csv");
      assert.equal(error.diagnostic.line, line, text);
      assert.ok(error.diagnostic.column > 0, text);
      if (code === "duplicate-ci") assert.match(error.message, /first specified on line 2/);
      if (text.includes('"unclosed')) assert.ok(error.cause instanceof SyntaxError && error.cause.stack);
      return true;
    });
  }
  assert.equal(node(previous, "n10").level, 5);
  assert.equal(node(previous, "n10").ciInputData.fields[3].value, "0.87");
});

test("old two-column names and old fixed-column validation remain compatible", () => {
  const base = importAigSource(".model names\n.inputs ci newCiLv\n.outputs y\n.names ci newCiLv y\n11 1\n.end", { format: "blif" });
  assert.equal(isAigCiLevelText("ci 3"), false);
  assert.equal(isAigCiLevelText("newCiLv 2"), false);
  const result = apply(base, "ci 3\nnewCiLv 2");
  assert.equal(node(result, "ci").level, 3);
  assert.equal(node(result, "newCiLv").level, 2);
  assert.throws(() => apply(base, "point at_level custom\nci 3 value"), { code: "aig.level-header" });
  assert.equal(isAigCiLevelText('ci,"metric,one",newCiLv\nn10,1,2'), true);
});

test("CI input rejects DOT and bounds source input before binding", () => {
  const dot = importAigSource('digraph { edge [dir=back]; p [shape=triangle,label="n10"]; q [shape=triangle,label="b"]; ' +
    'g [label="3"]; o [shape=invtriangle,label="y"]; g -> p; g -> q; o -> g; }', { format: "dot" });
  assert.throws(() => apply(dot, "ci,newCiLv\nn10,2"), { code: "aig.level-ci-domain" });
  assert.equal(node(apply(dot, "n10 2"), "p").level, 2);
  assert.throws(() => apply(original(), "x".repeat(AIG_IMPORT_LIMITS.sourceCharacters + 1)), { code: "aig.level-limit" });
  assert.throws(() => rows(null), { code: "aig.level-limit" });
});
