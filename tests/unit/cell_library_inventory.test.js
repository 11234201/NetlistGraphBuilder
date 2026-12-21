import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { parseLibertyFunction } from "../../src/infer/liberty_function.js";
import { builtinCellCatalog } from "../../src/infer/builtin_cell_catalog_data.js";
import { inventoryCellLibraries, readInventoryMetadata, runCellLibraryInventory, serializeBuiltinCellCatalog, selectBuiltinCellCatalogFamilies }
  from "../../tools/inventory_cell_libraries.mjs";

const input = (name, extra = "") => `pin(${name}) { direction : input; ${extra} }`;
const output = (name, expression, extra = "") => `pin(${name}) { direction : output; function : "${expression}"; ${extra} }`;
const cell = (name, body) => `cell(${name}) { ${body} }`;
const library = (body) => `library(test) { ${body} }`;

test("vendor metadata without semicolons preserves the following cell and pin flags", () => {
  const text = library(cell("C", `area :
    1.2
    is_macro_cell:true;
    vendor_table(1,2)
    pin(CLK) { capacitance:0.1
      clock_gate_clock_pin:true; direction:input; }
  `));
  const entry = readInventoryMetadata(text).get("C");
  assert.equal(entry.attributes.is_macro_cell, "true");
  assert.equal(entry.pins.CLK.clock_gate_clock_pin, "true");
});

test("catalog source admission preserves merged facts and removes only unadmitted evidence", () => {
  const facts = { kind: "and", status: "combinational", category: "gate",
    pins: { A: { direction: "input" }, Y: { direction: "output" } }, outputs: { Y: ["A"] } };
  const original = JSON.parse(JSON.stringify({ SHARED: { ...facts, sourceFamilies: ["approved", "restricted"] },
    REMOVED: { ...facts, sourceFamilies: ["restricted"] }, __safe: { ...facts, sourceFamilies: ["approved"] } }));
  const before = JSON.stringify(original);
  const selected = selectBuiltinCellCatalogFamilies(original, ["approved"]);
  assert.deepEqual(Object.keys(selected), ["SHARED", "__safe"]);
  assert.deepEqual(selected.SHARED, { ...facts, sourceFamilies: ["approved"] });
  assert.equal(JSON.stringify(original), before);
  assert.equal(Object.keys(selectBuiltinCellCatalogFamilies(original, [])).length, 0);
  assert.throws(() => selectBuiltinCellCatalogFamilies({ BAD: facts }, ["approved"]), /Missing source evidence/);
});

test("shipped catalog keeps only admitted source families and carries independent notices", async () => {
  const sources = JSON.parse(await readFile(new URL("../../docs/research/cell_library_inventory_sources.json", import.meta.url), "utf8"));
  const allowed = new Set(sources.releaseAdmission.allowedFamilies);
  assert.equal(allowed.has("GSCLib-3.0"), false);
  for (const [name, facts] of Object.entries(builtinCellCatalog)) {
    assert.ok(facts.sourceFamilies.length > 0, name);
    assert.ok(facts.sourceFamilies.every((family) => allowed.has(family)), name);
  }
  assert.equal(Object.keys(builtinCellCatalog).length, sources.releaseAdmission.catalogTypes);
  const notice = await readFile(new URL("../../src/infer/builtin_cell_catalog_notice.txt", import.meta.url), "utf8");
  assert.match(notice, /Nangate Open Cell Library License, Version 1\.0/);
  assert.match(notice, /Redistribution and use in source and binary forms/);
  assert.match(notice, /Apache License/);
});

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), "ngb-cell-inventory-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("inventory merges gzip/plain copies and equivalent PVT semantics, but excludes AND/OR conflicts", async (t) => {
  const directory = await workspace(t);
  const first = library(cell("SHARED", input("A") + input("B") + output("Y", "A & B")) +
    cell("MERGE", input("A") + input("B") + output("Y", "A | B")));
  const second = library(cell("SHARED", input("A") + input("B") + output("Y", "A | B")) +
    cell("MERGE", input("A") + input("B") + output("Y", "B + A")));
  await writeFile(join(directory, "first.lib"), first);
  await writeFile(join(directory, "first.lib.gz"), gzipSync(first));
  await writeFile(join(directory, "second.lib"), second);
  const result = await inventoryCellLibraries({ libraries: [
    { family: "one", path: "first.lib", includeBuiltin: true },
    { family: "one", path: "first.lib.gz", includeBuiltin: true },
    { family: "two", path: "second.lib", includeBuiltin: false }
  ] }, { baseDirectory: directory });
  assert.equal(result.report.status, "partial");
  assert.equal(result.report.summary.files, 3);
  assert.equal(result.report.summary.uniqueFileBlobs, 3);
  assert.equal(result.report.summary.uniqueContentBlobs, 2);
  assert.equal(result.report.summary.definitions, 6);
  assert.equal(result.report.summary.uniqueContentDefinitions, 4);
  assert.equal(result.report.summary.uniqueExactTypes, 2);
  assert.equal(result.report.summary.semanticConflicts, 1);
  assert.equal(result.report.conflicts[0].name, "SHARED");
  assert.equal(Object.hasOwn(result.catalog, "SHARED"), false);
  assert.deepEqual(result.catalog.MERGE.outputs.Y, ["A", "B"]);
  assert.deepEqual(result.catalog.MERGE.sourceFamilies, ["one"]);
  assert.equal(result.report.families.one.uniqueContentBlobs, 1);
  assert.equal(result.report.diagnostics[0].level, "warning");
  const reversed = await inventoryCellLibraries({ libraries: [
    { family: "two", path: "second.lib", includeBuiltin: false },
    { family: "one", path: "first.lib.gz" }, { family: "one", path: "first.lib" }
  ] }, { baseDirectory: directory });
  assert.equal(serializeBuiltinCellCatalog(result.catalog), serializeBuiltinCellCatalog(reversed.catalog));
});

test("catalog preserves exact per-output dependencies, constants, names and safe boundary categories", async (t) => {
  const directory = await workspace(t);
  const source = library([
    cell("SPLIT", input("A") + input("B") + input("C") + output("Y", "(A & B) | C") + output("Z", "A")),
    cell("COMPLEX", input("A") + input("B") + input("C") + output("Y", "!(A & B | C)")),
    cell("TIE", input("A") + output("Y", "A | !A")),
    cell("FF", input("CLK", "clock : true;") + input("D") + output("Q", "IQ") +
      'ff(IQ, IQN) { clocked_on : "CLK"; next_state : "D"; }'),
    cell("LATCH", input("EN") + input("D") + output("Q", "IQ") +
      'latch(IQ, IQN) { enable : "EN"; data_in : "D"; }'),
    cell("ICG", 'statetable("CLK EN", "IQ") { table : "L H : - : H"; } clock_gating_integrated_cell : latch_posedge; ' + input("CLK", "clock_gate_clock_pin : true;") +
      input("EN", "clock_gate_enable_pin : true;") + output("GCLK", "CLK & EN")),
    cell("TRI", input("A") + input("EN") + output("Y", "A", 'three_state : "!EN";')),
    cell("BIDIR", "pin(IO) { direction : inout; }"),
    cell("FILL", 'is_filler_cell : true; pg_pin(VDD) { pg_type : primary_power; }'),
    cell("MACRO", 'is_macro_cell : true;' + input("A") + output("Y", "A")),
    cell("UNKNOWN", input("A") + output("Y", "A ? 1 : 0")),
    cell("NO_FUNCTION", input("A") + 'pin(Y) { direction : output; }'),
    cell('"__proto__"', input("A") + output("Y", "A")),
    cell("POISON", '// is_macro_cell : true;\n' + input("A") + output("Y", "A",
      'timing() { is_macro_cell : true; clock_gating_integrated_cell : latch_posedge; note : "is_macro_cell : true;"; }'))
  ].join("\n"));
  await writeFile(join(directory, "cells.lib"), source);
  const { catalog, report } = await inventoryCellLibraries([{ family: "fixture", path: "cells.lib" }], { baseDirectory: directory });
  assert.equal(report.status, "ok");
  assert.deepEqual(catalog.SPLIT.outputs.Y, ["A", "B", "C"]);
  assert.deepEqual(catalog.SPLIT.outputs.Z, ["A"]);
  assert.equal(catalog.SPLIT.category, "multi-output");
  assert.equal(catalog.COMPLEX.category, "complex");
  assert.equal(catalog.COMPLEX.status, "combinational");
  assert.equal(catalog.TIE.category, "constant");
  assert.deepEqual(catalog.TIE.outputs.Y, []);
  for (const [name, category, status] of [
    ["FF", "dff", "sequential"], ["LATCH", "latch", "sequential"], ["ICG", "clock-gate", "sequential"],
    ["TRI", "tri-state", "three-state-or-inout"], ["BIDIR", "tri-state", "three-state-or-inout"],
    ["FILL", "physical", "physical-only"], ["MACRO", "macro", "unsupported"],
    ["UNKNOWN", "unknown", "unsupported"], ["NO_FUNCTION", "unknown", "unsupported"]
  ]) {
    assert.equal(catalog[name].category, category, name);
    assert.equal(catalog[name].status, status, name);
    assert.equal(Object.keys(catalog[name].outputs).length, 0, name);
  }
  assert.equal(catalog.FF.pins.CLK.role, "clock");
  assert.equal(catalog.ICG.pins.CLK.role, "clock");
  assert.equal(catalog.ICG.pins.EN.role, "enable");
  assert.equal(catalog.FILL.pins.VDD.role, "power");
  assert.equal(catalog.POISON.kind, "buf");
  const moduleText = serializeBuiltinCellCatalog(catalog, [{ name: "CONFLICT" }], { schemaVersion: 1 });
  assert.ok(!moduleText.includes("(A & B) | C"));
  assert.ok(!moduleText.includes('"function":'));
  const generated = await import(`data:text/javascript,${encodeURIComponent(moduleText)}`);
  assert.equal(Object.hasOwn(generated.builtinCellCatalog, "__proto__"), true);
  assert.deepEqual(generated.builtinCellCatalog.__proto__.outputs.Y, ["A"]);
  assert.deepEqual(generated.builtinCellConflicts, ["CONFLICT"]);
  assert.deepEqual(generated.builtinCellCatalogProvenance, { schemaVersion: 1 });
});

test("sequential and three-state equations participate in conflict detection", async (t) => {
  const directory = await workspace(t);
  for (const [file, d, enable] of [["one.lib", "D", "EN"], ["two.lib", "!D", "!EN"]]) {
    await writeFile(join(directory, file), library(
      cell("FF", input("CLK") + input("D") + output("Q", "IQ") +
        `ff(IQ, IQN) { clocked_on : "CLK"; next_state : "${d}"; }`) +
      cell("TRI", input("A") + input("EN") + output("Y", "A", `three_state : "${enable}";`)) +
      cell("ICG", `clock_gating_integrated_cell : latch_posedge; statetable("CLK D", "IQ") { table : "${file === "one.lib" ? "L H : - : H" : "L H : - : L"}"; }` +
        input("CLK") + input("D") + output("Q", "IQ"))));
  }
  const { catalog, report } = await inventoryCellLibraries([
    { family: "one", path: "one.lib" }, { family: "two", path: "two.lib" }
  ], { baseDirectory: directory });
  assert.equal(report.summary.semanticConflicts, 3);
  assert.equal(Object.keys(catalog).length, 0);
});

test("test/macro inventories remain counted but cannot become builtin entries", async (t) => {
  const directory = await workspace(t);
  await writeFile(join(directory, "fake.lib"), library(cell("FAKE", input("A") + output("Y", "A"))));
  const { catalog, report } = await inventoryCellLibraries([
    { family: "synthetic", path: "fake.lib", inventoryClass: "test-or-macro", includeBuiltin: false }
  ], { baseDirectory: directory });
  assert.equal(report.summary.files, 1);
  assert.equal(report.summary.testOrMacroFiles, 1);
  assert.equal(report.summary.excludedBuiltinFiles, 1);
  assert.equal(report.summary.catalogTypes, 0);
  assert.equal(Object.keys(catalog).length, 0);
});

test("developer truth budget covers nine inputs while the runtime default and thirteen-input bound stay intact", async (t) => {
  const directory = await workspace(t), names = Array.from({ length: 13 }, (_, index) => `A${index}`);
  assert.throws(() => parseLibertyFunction(names.slice(0, 9).join(" & "), new Set(names)), /function variable limit/);
  await writeFile(join(directory, "bounded.lib"), library(
    cell("NINE", names.slice(0, 9).map((name) => input(name)).join("") + output("Y", names.slice(0, 9).join(" & "))) +
    cell("THIRTEEN", names.map((name) => input(name)).join("") + output("Y", names.join(" & "))) +
    cell("ANTENNA_X1", input("A")) + cell("MYSTERY_LOAD", input("A")) +
    cell("ANTENNA_X2", input("A") + output("Y", "A"))));
  const { catalog } = await inventoryCellLibraries([{ family: "fixture", path: "bounded.lib" }], { baseDirectory: directory });
  assert.equal(catalog.NINE.status, "combinational");
  assert.equal(catalog.NINE.category, "complex");
  assert.deepEqual(catalog.NINE.outputs.Y, names.slice(0, 9).sort());
  assert.equal(catalog.THIRTEEN.status, "unsupported");
  assert.equal(Object.keys(catalog.THIRTEEN.outputs).length, 0);
  assert.equal(catalog.ANTENNA_X1.status, "physical-only");
  assert.equal(catalog.MYSTERY_LOAD.status, "unsupported");
  assert.equal(catalog.ANTENNA_X2.status, "combinational");
});

test("CLI failures are nonzero, scoped and serializable without replacing a previous catalog", async (t) => {
  const directory = await workspace(t), events = [];
  const manifest = join(directory, "manifest.json"), report = join(directory, "report.json"), catalog = join(directory, "catalog.js");
  await writeFile(manifest, JSON.stringify({ libraries: [{ family: "broken", path: "broken.lib" }] }));
  await writeFile(join(directory, "broken.lib"), "library(broken) { cell(A) {");
  await writeFile(catalog, "previous catalog\n");
  const result = await runCellLibraryInventory(["--manifest", manifest, "--output", report, "--catalog", catalog], {
    logProcess(...event) { events.push(event); throw new Error("sink unavailable"); }
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.output.catalogPath, null);
  assert.equal(events.length, 1);
  assert.ok(events[0][3].error instanceof Error);
  assert.match(events[0][3].error.message, /Unexpected end/);
  const stored = JSON.parse(await readFile(report, "utf8"));
  const diagnostic = stored.diagnostics[0];
  assert.equal(diagnostic.details.operation, "cell-library.inventory");
  assert.equal(diagnostic.details.code, "cell-library.inventory-failed");
  assert.equal(diagnostic.details.family, "broken");
  assert.equal(diagnostic.details.fileName, join(directory, "broken.lib"));
  assert.equal(diagnostic.details.error.name, "Error");
  assert.match(diagnostic.details.error.stack, /liberty/);
  assert.equal(await readFile(catalog, "utf8"), "previous catalog\n");
  const badArgs = await runCellLibraryInventory(["--manifest"]);
  assert.equal(badArgs.exitCode, 1);
  assert.equal(badArgs.output.diagnostic.details.error.name, "Error");
  const overwrite = await runCellLibraryInventory(["--manifest", manifest, "--output", join(directory, "broken.lib")]);
  assert.equal(overwrite.exitCode, 1);
  assert.match(overwrite.output.diagnostic.details.error.message, /must not overwrite/);
  assert.equal(await readFile(join(directory, "broken.lib"), "utf8"), "library(broken) { cell(A) {");
});

test("an empty inventory is a successful empty result without error diagnostics", async () => {
  const { catalog, report } = await inventoryCellLibraries({ libraries: [] });
  assert.equal(report.status, "ok");
  assert.equal(report.summary.files, 0);
  assert.equal(report.summary.catalogTypes, 0);
  assert.deepEqual(report.diagnostics, []);
  assert.equal(Object.keys(catalog).length, 0);
});
