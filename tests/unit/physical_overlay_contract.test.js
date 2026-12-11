import test from "node:test";
import assert from "node:assert/strict";
import { normalizePhysicalOverlay, PhysicalOverlayError, PHYSICAL_OVERLAY_VERSION, PHYSICAL_OVERLAY_LIMITS } from "../../src/contracts/physical_overlay.js";
import { createProcessLog } from "../../src/app/processLog.js";

const ref = (kind = "cell", canonicalId = "u/left[1]", extra = {}) => ({ kind, moduleName: "child", occurrencePath: ["u/slash", "u[0]"],
  canonicalId, displayName: "\\" + canonicalId, escaped: true, ...extra });
function overlay() {
  return { version: 1, kind: "physical-overlay", designId: "example-chip", sourceRevision: 7, overlayId: "placement-run-7", rootModuleName: "top",
    coordinateFrame: { version: 1, id: "floorplan-7", space: "physical-design", unit: "um", origin: { x: 100, y: -50 },
      xDirection: "right", yDirection: "up", bounds: { x: -200, y: -100, width: 400, height: 200 } },
    placements: [{ objectRef: ref(), bounds: { x: -150.5, y: -20, width: 10, height: 20 }, orientation: "FN" }],
    wirelengths: [{ objectRef: ref("net", "n/data[7:0]"), estimatedWirelength: 240.5, method: "hpwl" }],
    congestion: [{ binId: "bin-1/M2", bounds: { x: -200, y: -100, width: 50, height: 50 }, layer: "M2", utilization: 1.25 }],
    density: [{ binId: "bin-1", bounds: { x: -200, y: -100, width: 50, height: 50 }, fraction: 0.75 }] };
}
function rejects(value, path, options) {
  assert.throws(() => normalizePhysicalOverlay(value, options), error => {
    assert.ok(error instanceof PhysicalOverlayError); assert.equal(error.code, "physical.overlay-invalid");
    assert.equal(error.path, path); assert.equal(error.diagnostic.fieldPath, path); assert.ok(error.stack);
    return true;
  });
}

test("physical attributes normalize into an independent deeply immutable snapshot with explicit physical frame and source binding", () => {
  const input = overlay(), before = JSON.stringify(input), result = normalizePhysicalOverlay(input);
  assert.equal(PHYSICAL_OVERLAY_VERSION, 1); assert.ok(Object.isFrozen(PHYSICAL_OVERLAY_LIMITS));
  assert.deepEqual(result, input); assert.notEqual(result, input); assert.notEqual(result.placements[0], input.placements[0]);
  assert.ok(Object.isFrozen(result.coordinateFrame.origin)); assert.ok(Object.isFrozen(result.placements[0].objectRef.occurrencePath));
  assert.ok(Object.isFrozen(result.congestion[0].bounds)); assert.ok(Object.isFrozen(result.wirelengths));
  assert.throws(() => { result.density[0].fraction = 0.1; }, TypeError);
  input.placements[0].bounds.x = -100; input.placements[0].objectRef.occurrencePath[0] = "changed";
  assert.equal(result.placements[0].bounds.x, -150.5); assert.deepEqual(result.placements[0].objectRef.occurrencePath, ["u/slash", "u[0]"]);
  assert.equal(Object.isFrozen(input), false); assert.notEqual(JSON.stringify(input), before);
  assert.equal(result.congestion[0].utilization, 1.25, "oversubscribed routing is a valid ratio above one");
});

test("empty overlays, zero-area object points and signed coordinates are ordinary valid data", () => {
  const empty = overlay(); empty.placements = empty.wirelengths = empty.congestion = empty.density = [];
  assert.deepEqual(normalizePhysicalOverlay(empty).placements, []);
  const point = overlay(); point.placements[0].bounds = { x: -0, y: -0, width: 0, height: 0 };
  point.placements[0].objectRef = ref("pin", "u", { terminalId: "A/B" });
  const result = normalizePhysicalOverlay(point);
  assert.equal(Object.is(result.placements[0].bounds.x, -0), false); assert.equal(result.placements[0].objectRef.terminalId, "A/B");
  assert.deepEqual(result.placements[0].objectRef.occurrencePath, ["u/slash", "u[0]"]);
});

test("DBU frames require an explicit integer conversion scale and integer coordinate geometry", () => {
  const input = overlay(); input.coordinateFrame.unit = "dbu"; input.coordinateFrame.dbuPerMicron = 2000; input.placements[0].bounds.x = -150;
  const result = normalizePhysicalOverlay(input); assert.equal(result.coordinateFrame.dbuPerMicron, 2000);
  delete input.coordinateFrame.dbuPerMicron; rejects(input, "$.coordinateFrame.dbuPerMicron");
  input.coordinateFrame.dbuPerMicron = 0; rejects(input, "$.coordinateFrame.dbuPerMicron");
  input.coordinateFrame.dbuPerMicron = 1000; input.placements[0].bounds.x = -150.5; rejects(input, "$.placements[0].bounds.x");
  const micron = overlay(); micron.coordinateFrame.dbuPerMicron = 1000; rejects(micron, "$.coordinateFrame.dbuPerMicron");
});

test("versions, units, origin/axis conventions, required fields and unknown fields are closed and never coerced", () => {
  for (const [damage, path] of [
    [value => { value.version = 2; }, "$.version"], [value => { value.version = "1"; }, "$.version"],
    [value => { value.kind = "positioned-graph"; }, "$.kind"], [value => { value.sourceRevision = "7"; }, "$.sourceRevision"],
    [value => { value.sourceRevision = 0; }, "$.sourceRevision"], [value => { delete value.rootModuleName; }, "$.rootModuleName"],
    [value => { value.coordinateFrame.version = 2; }, "$.coordinateFrame.version"],
    [value => { value.coordinateFrame.space = "schematic"; }, "$.coordinateFrame.space"],
    [value => { value.coordinateFrame.unit = "px"; }, "$.coordinateFrame.unit"],
    [value => { value.coordinateFrame.yDirection = "auto"; }, "$.coordinateFrame.yDirection"],
    [value => { value.coordinateFrame.xDirection = "left"; }, "$.coordinateFrame.xDirection"],
    [value => { value.debug = true; }, "$.[unknown]"],
    [value => { value.placements[0].orientation = undefined; }, "$.placements[0].orientation"],
    [value => { value.wirelengths[0].method = "signoff"; }, "$.wirelengths[0].method"]
  ]) { const input = overlay(); damage(input); rejects(input, path); }
});

test("non-finite, negative and out-of-frame metrics reject precise paths instead of clamping or silently dropping values", () => {
  for (const invalid of [NaN, Infinity, -Infinity, "10", BigInt(10)]) {
    const input = overlay(); input.placements[0].bounds.x = invalid; rejects(input, "$.placements[0].bounds.x");
  }
  for (const [damage, path] of [
    [value => { value.placements[0].bounds.width = -1; }, "$.placements[0].bounds.width"],
    [value => { value.placements[0].bounds.x = -201; }, "$.placements[0].bounds"],
    [value => { value.coordinateFrame.bounds.x = 200; value.coordinateFrame.bounds.width = Number.MAX_SAFE_INTEGER; }, "$.coordinateFrame.bounds"],
    [value => { value.coordinateFrame.origin.x = Number.MAX_VALUE; }, "$.coordinateFrame.origin.x"],
    [value => { value.coordinateFrame.origin.x = Number.MAX_SAFE_INTEGER; }, "$.coordinateFrame.bounds"],
    [value => { value.wirelengths[0].estimatedWirelength = -1; }, "$.wirelengths[0].estimatedWirelength"],
    [value => { value.congestion[0].utilization = -0.1; }, "$.congestion[0].utilization"],
    [value => { value.density[0].fraction = 1.01; }, "$.density[0].fraction"],
    [value => { value.congestion[0].bounds.width = 0; }, "$.congestion[0].bounds"],
    [value => { value.coordinateFrame.bounds.height = 0; }, "$.coordinateFrame.bounds"]
  ]) { const input = overlay(); damage(input); rejects(input, path); }
});

test("references preserve names independently of labels, require pin identity and reject duplicates without merging occurrences", () => {
  const input = overlay(); input.placements.push({ ...input.placements[0], objectRef: ref("cell", "constructor", { displayName: "Any label" }) });
  input.placements.push({ ...input.placements[0], objectRef: ref("cell", "u/left[1]", { occurrencePath: ["other"] }) });
  assert.equal(normalizePhysicalOverlay(input).placements.length, 3);
  input.placements.push(input.placements[0]); rejects(input, "$.placements[3]");
  const pin = overlay(); pin.placements[0].objectRef.kind = "pin"; rejects(pin, "$.placements[0].objectRef.terminalId");
  const notPin = overlay(); notPin.placements[0].objectRef.terminalId = "Y"; rejects(notPin, "$.placements[0].objectRef.terminalId");
  const wire = overlay(); wire.wirelengths.push(wire.wirelengths[0]); rejects(wire, "$.wirelengths[1]");
  const bins = overlay(); bins.density.push(bins.density[0]); rejects(bins, "$.density[1]");
});

test("pollution keys, changed prototypes, symbols, classes and hidden fields are rejected without changing global objects", () => {
  for (const key of ["__proto__", "constructor", "prototype"]) {
    const input = overlay(); Object.defineProperty(input.coordinateFrame.origin, key, { value: { polluted: true }, enumerable: true });
    rejects(input, "$.coordinateFrame.origin." + key);
  }
  const changed = overlay(); Object.setPrototypeOf(changed.placements[0], { inherited: true }); rejects(changed, "$.placements[0]");
  const date = overlay(); date.coordinateFrame.origin = new Date(); rejects(date, "$.coordinateFrame.origin");
  const symbol = overlay(); symbol[Symbol("secret")] = "hidden"; rejects(symbol, "$");
  const hidden = overlay(); Object.defineProperty(hidden, "designId", { value: "chip", enumerable: false }); rejects(hidden, "$.designId");
  assert.equal({}.polluted, undefined);
  const nullRecord = overlay(); nullRecord.coordinateFrame.origin = Object.assign(Object.create(null), nullRecord.coordinateFrame.origin);
  assert.equal(normalizePhysicalOverlay(nullRecord).coordinateFrame.origin.x, 100);
});

test("accessors, toJSON hooks and cyclic graphs cannot be executed or traversed indefinitely", () => {
  let invoked = 0;
  const input = overlay(); Object.defineProperty(input.placements[0].bounds, "x", { enumerable: true, get() { invoked++; throw new Error("must not execute"); } });
  rejects(input, "$.placements[0].bounds.x"); assert.equal(invoked, 0);
  const array = overlay(); Object.defineProperty(array.placements, "0", { enumerable: true, get() { invoked++; return {}; } });
  rejects(array, "$.placements[0]"); assert.equal(invoked, 0);
  const hook = overlay(); hook.toJSON = () => { invoked++; return {}; }; rejects(hook, "$.toJSON"); assert.equal(invoked, 0);
  const cycle = overlay(); cycle.coordinateFrame.origin = cycle; rejects(cycle, "$.coordinateFrame.origin.[unknown]");
  const arrayCycle = overlay(); arrayCycle.placements[0].objectRef.occurrencePath[0] = arrayCycle.placements;
  rejects(arrayCycle, "$.placements[0].objectRef.occurrencePath[0]");
});

test("sparse, decorated and subclassed arrays fail while original descriptor exceptions remain as causes", () => {
  const sparse = overlay(); sparse.placements.length = 2; rejects(sparse, "$.placements");
  const extra = overlay(); extra.placements.extra = true; rejects(extra, "$.placements");
  class CustomArray extends Array {}
  const custom = overlay(); custom.density = new CustomArray(); rejects(custom, "$.density");
  const original = new Error("descriptor source failed"), hostile = overlay();
  hostile.coordinateFrame.origin = new Proxy({}, { ownKeys() { throw original; } });
  assert.throws(() => normalizePhysicalOverlay(hostile), error => error.path === "$.coordinateFrame.origin" && error.cause === original);
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  const input = overlay(); input.coordinateFrame.origin = revoked.proxy;
  assert.throws(() => normalizePhysicalOverlay(input), error => error.path === "$.coordinateFrame.origin" && error.cause instanceof TypeError);
});

test("object/bin budgets are shared across collections and value/text/path budgets are explicit", () => {
  rejects(overlay(), "$.wirelengths[0]", { limits: { maxObjects: 1 } });
  rejects(overlay(), "$.density[0]", { limits: { maxBins: 1 } });
  rejects(overlay(), "$.version", { limits: { maxValues: 1 } });
  rejects(overlay(), "$.kind", { limits: { maxStringLength: 2 } });
  rejects(overlay(), "$.designId", { limits: { maxTotalCharacters: 20 } });
  rejects(overlay(), "$.placements[0].objectRef.occurrencePath", { limits: { maxOccurrenceDepth: 1 } });
  for (const [limits, field] of [[{ maxObjects: 100001 }, "maxObjects"], [{ extra: 1 }, "[unknown]"], [{ maxBins: 0 }, "maxBins"], [{ maxValues: 1.5 }, "maxValues"]])
    rejects(overlay(), "$.limits." + field, { limits });
  let invoked = 0;
  const options = Object.defineProperty({}, "limits", { enumerable: true, get() { invoked++; return {}; } });
  rejects(overlay(), "$.options.limits", options); assert.equal(invoked, 0);
});

test("the pure contract never logs; an eventual owning boundary can retain and sanitize its original error once", () => {
  const input = overlay(); input.placements[0].bounds.x = Infinity;
  const log = createProcessLog(); let original;
  try { normalizePhysicalOverlay(input); } catch (error) { original = error; }
  assert.equal(log.entries().length, 0);
  log.append({ level: "error", phase: "import", message: "Physical overlay was rejected; current view retained", details: {
    operation: "physical.overlay.import", code: original.code, error: original, documentId: "doc-7", documentRevision: 7,
    requestId: "physical-1", retainedPreviousView: true
  } });
  const output = log.toJsonLines(); assert.match(output, /physical.overlay-invalid/); assert.match(output, /placements\[0\]\.bounds\.x/);
  assert.match(output, /physical_overlay_contract\.test\.js/); assert.doesNotMatch(output, /placement-run-7|n\/data|"wirelengths"/);
  const malicious = overlay(); malicious["PRIVATE_CREDENTIAL_NETLIST_SENTINEL"] = true;
  let invalid;
  try { normalizePhysicalOverlay(malicious); } catch (error) { invalid = error; }
  assert.equal(invalid.path, "$.[unknown]");
  log.append({ level: "error", phase: "import", message: "Physical overlay was rejected", details: { error: invalid } });
  assert.doesNotMatch(log.toJsonLines(), /PRIVATE_CREDENTIAL_NETLIST_SENTINEL/);
});
