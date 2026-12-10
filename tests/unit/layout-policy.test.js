import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_LAYOUT_POLICY,
  LAYOUT_SPACING_STEP,
  LAYOUT_SPACING_LIMITS,
  normalizeLayoutPolicy,
  snapLayoutSpacingValue
} from "../../src/layout/layoutPolicy.js";
import { LEGACY_LAYOUT_POLICY } from "../support/legacy_layout_policy.js";

test("Netlist layout policy exposes only the four consumed spacing fields", () => {
  assert.deepEqual(DEFAULT_LAYOUT_POLICY, {
    name: "schematic-readable-v1",
    spacing: { margin: 48, topPadding: 160, cellSpacing: 8, cellPinPitch: 36 }
  });
  assert.deepEqual(Object.keys(LAYOUT_SPACING_LIMITS).sort(), Object.keys(DEFAULT_LAYOUT_POLICY.spacing).sort());
});

test("direct spacing values snap to the nearest configured step", () => {
  assert.equal(LAYOUT_SPACING_STEP, 4);
  assert.equal(snapLayoutSpacingValue(29, LAYOUT_SPACING_LIMITS.cellSpacing), 28);
  assert.equal(snapLayoutSpacingValue(30, LAYOUT_SPACING_LIMITS.cellSpacing), 32);
  assert.equal(snapLayoutSpacingValue(2, LAYOUT_SPACING_LIMITS.cellSpacing), 4);
  assert.equal(snapLayoutSpacingValue(319, LAYOUT_SPACING_LIMITS.cellSpacing), 320);
  assert.equal(snapLayoutSpacingValue("invalid", LAYOUT_SPACING_LIMITS.cellSpacing, 4, 24), 24);
});

test("layout policy bounds active spacing without mutating its input", () => {
  const input = { name: "imported", spacing: {
    cellSpacing: 999, cellPinPitch: 500, margin: "invalid", topPadding: 9999
  } };
  const before = structuredClone(input);
  assert.deepEqual(normalizeLayoutPolicy(input), { name: "imported", spacing: {
    cellSpacing: 320, cellPinPitch: 72, margin: 48, topPadding: 800
  } });
  assert.deepEqual(input, before);
  assert.deepEqual(normalizeLayoutPolicy({ spacing: {
    cellSpacing: "12", cellPinPitch: 1, margin: 1, topPadding: 0
  } }).spacing, { margin: 8, topPadding: 0, cellSpacing: 12, cellPinPitch: 18 });
});

test("old Simple tuning fields are accepted but never enter the current policy", () => {
  const before = structuredClone(LEGACY_LAYOUT_POLICY);
  assert.deepEqual(normalizeLayoutPolicy(LEGACY_LAYOUT_POLICY), DEFAULT_LAYOUT_POLICY);
  assert.deepEqual(LEGACY_LAYOUT_POLICY, before);
  const imported = { ...before, spacing: { ...before.spacing,
    margin: 64, topPadding: 200, cellSpacing: 28, cellPinPitch: 44, unknownSpacing: 99
  }, unknownSection: { enabled: true } };
  const normalized = normalizeLayoutPolicy(imported);
  assert.deepEqual(normalized, { name: before.name, spacing: {
    margin: 64, topPadding: 200, cellSpacing: 28, cellPinPitch: 44
  } });
  assert.deepEqual(normalizeLayoutPolicy(normalized), normalized);
});
