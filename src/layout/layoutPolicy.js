export const DEFAULT_LAYOUT_POLICY = Object.freeze({
  name: "schematic-readable-v1",
  spacing: Object.freeze({
    margin: 48,
    topPadding: 0,
    cellSpacing: 8,
    cellPinPitch: 36
  })
});

export const LAYOUT_SPACING_LIMITS = Object.freeze({
  margin: Object.freeze([8, 200]),
  topPadding: Object.freeze([0, 800]),
  cellSpacing: Object.freeze([4, 320]),
  cellPinPitch: Object.freeze([18, 72])
});

export const LAYOUT_SPACING_STEP = 4;

export function snapLayoutSpacingValue(value, limits, step = LAYOUT_SPACING_STEP, fallback = null) {
  const numeric = Number(value);
  const minimum = Number(limits?.[0]);
  const maximum = Number(limits?.[1]);
  const increment = Number(step);
  if (!Number.isFinite(numeric) || !Number.isFinite(minimum) ||
    !Number.isFinite(maximum) || !Number.isFinite(increment) || increment <= 0) {
    return fallback;
  }
  return clamp(
    Math.round(clamp(numeric, minimum, maximum) / increment) * increment,
    minimum,
    maximum
  );
}

// Netlist policy only: old Session/Golden fields remain readable, but retired
// Simple tuning fields never enter current state, cache keys or new snapshots.
export function normalizeLayoutPolicy(policy = {}) {
  const spacing = {};
  for (const [key, [minimum, maximum]] of Object.entries(LAYOUT_SPACING_LIMITS)) {
    const value = Number(policy?.spacing?.[key]);
    spacing[key] = Number.isFinite(value)
      ? clamp(value, minimum, maximum)
      : DEFAULT_LAYOUT_POLICY.spacing[key];
  }
  return {
    name: policy?.name || DEFAULT_LAYOUT_POLICY.name,
    spacing
  };
}

// Archive-only migration: missing padding predates the new-workspace default.
// Keep the old Number conversion (including explicit 0/null/empty string).
export function normalizeLegacyNetlistLayoutPolicy(policy) {
  const numeric = Number(policy?.spacing?.topPadding);
  return normalizeLayoutPolicy({ ...policy, spacing: { ...policy?.spacing,
    topPadding: Number.isFinite(numeric) ? numeric : 160 } });
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}
