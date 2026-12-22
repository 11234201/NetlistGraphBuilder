import assert from "node:assert/strict";
import test from "node:test";
import { runCooperativeTask } from "../../src/application/cooperative_task.js";
import { createLibertyLibraryService } from "../../src/domains/netlist/liberty_import.js";
import { encodeFileIrFrames } from "../../src/foundation/file_ir_frames.js";

const name = "test.lib";
const service = () => createLibertyLibraryService({ execute: runCooperativeTask });
const sample = [
  'library(corner) { time_unit:"1ns"; bus_naming_style:"%s<%d>";',
  'type(word) { bit_from:1; bit_to:-1; }',
  'cell(W) { bus(D) { bus_type:word; direction:input; clock:true; pin("D<0>"){clock:false;} }',
  '  pg_pin(V) { pg_type:primary_power; } pin(S){} }',
  'cell(REG) { ff(Q,NQ){clocked_on:C; next_state:D;} pin(C,D){direction:input;} }',
  'cell(MUX) { pin(A,B,S){direction:input;} pin(Y){direction:output;function:"!S A + S B";} }',
  'cell(AOI) { pin(A,B,C){direction:input;} pin(Y){direction:output;function:"!(A B + C)";} }',
  'cell(OTHER) { pin(Y){direction:output;function:"missing";} }',
  '}'
].join("\n");

// Build valid transport frames, even for corrupted models. Failures must be
// caught by the domain boundary, independently of checksum verification.
function source(model) {
  const id = "result";
  const frames = [...encodeFileIrFrames(model, { id, kind: "liberty" })];
  return { id, compressed: false, size: model.sizeBytes, readFrame: async index => ({ frame: frames[index] }) };
}

test("Liberty IR retains source positions, recognized gates and descriptive kinds", async () => {
  const library = service();
  const whole = sample + [
    'library("另一组") {',
    'cell(__proto__){pin(constructor,toString,__proto__){direction:input;}}',
    'cell(L){latch(IQ,IQN){enable:E;data_in:D;}}',
    'cell(LB){latch_bank(IQ,IQN,2){enable:E;data_in:D;}}',
    'cell(FB){ff_bank(IQ,IQN,2){clocked_on:E;next_state:D;}}',
    'cell(B){bundle(A){members(X,Y);}}',
    'cell(Z){pin(P){direction:inout;}}',
    'cell(O){pin(X,Y){direction:output;function:"1";}}',
    'cell(K){pin(Y){direction:output;function:"0";}}',
    'cell(C){pin(A,B,C){direction:input;}pin(Y){direction:output;function:"!(A B + A C)";}}',
    'cell(I){pin(A){direction:input;}pin(Y){direction:output;function:"!A";}}',
    '}'
  ].join("\n");
  const expected = await library.importText(whole, { name });
  const imported = await library.importText(null, { name, source: source(expected) });
  assert.deepEqual(imported, expected);
  assert.equal(imported.cells.AOI.logic.kind, "aoi");
  assert.equal(imported.cells.MUX.logic.selectPin, "S");
  assert.equal(imported.cells.REG.logic.kind, "dff");
  assert.deepEqual(imported.cells.W.buses[0].members, ["D<1>", "D<0>", "D<-1>"]);
  assert.ok(Object.isFrozen(imported.cells.REG.sequential[0].attributes));
  assert.deepEqual(imported.diagnostics.map(item => item.code).sort(),
    ["invalid-direction", "unsupported-bundle", "unsupported-function"]);
});

test("malformed nested Liberty records never replace the active library", async () => {
  const library = service();
  const active = await library.importText(sample, { name });
  for (const corrupt of [
    m => m.libraries[0].attributes.sourceText = sample,
    m => m.libraries[0].attributes.time_unit = 1,
    m => m.libraries[0].span.start.column = 0,
    m => m.cells.W.span.end.offset = m.sizeBytes + 1,
    m => m.cells.W.pins.D.span.start.line = 1n,
    m => m.cells.W.powerPins.V.span.end.file = name,
    m => m.cells.W.powerPins = m.cells.W.pins,
    m => m.cells.W.buses[0].name = "absent",
    m => m.cells.W.buses[0].members.reverse(),
    m => m.cells.W.buses[0].from = "1",
    m => m.cells.W.buses[0].text = sample,
    m => m.cells.W.pins.D.clock = true,
    m => m.cells.REG.sequential[0].type = "other",
    m => m.cells.REG.sequential[0].attributes.clear = {},
    m => m.cells.REG.sequential[0].attributes.raw = sample,
    m => m.cells.REG.sequential[0].args.push(m),
    m => m.cells.REG.sequential[0].snapshot = m,
    m => m.cells.REG.logic.kind = "other",
    m => m.cells.MUX.logic.selectPin = "Y",
    m => m.cells.MUX.logic.status = "interface-only",
    m => m.cells.MUX.logic.selectPin = ["S"],
    m => m.cells.AOI.logic.legacyStatus = "recognized",
    m => m.cells.AOI.logic.table = [{}],
    m => m.cells.OTHER.logic.reason = 7,
    m => m.diagnostics[0].severity = "error",
    m => m.diagnostics[0].cellName = "absent",
    m => m.diagnostics[0].code = "other",
    m => m.diagnostics[0].span.end = m.diagnostics[0].span.start,
    m => m.diagnostics[0].source = sample
  ]) {
    const model = structuredClone(active);
    Object.setPrototypeOf(model.cells, null);
    corrupt(model);
    await assert.rejects(library.importText(null, { name, source: source(model) }),
      { code: "liberty.invalid-model" }, String(corrupt));
    assert.equal(library.read(), active);
  }
});

test("untrusted progress cannot inject extra details or malformed counters", async () => {
  const library = service();
  const active = await library.importText(sample, { name });
  for (const progress of [{ phase: "read", bytes: -1 }, { phase: "read", detail: sample }, { phase: "other" }]) {
    const remote = source(active);
    const read = remote.readFrame;
    remote.readFrame = async () => {
      remote.readFrame = read;
      return { pending: true, progress };
    };
    await assert.rejects(library.importText(null, { name, source: remote }), { code: "liberty.invalid-model" });
    assert.equal(library.read(), active);
  }
});
