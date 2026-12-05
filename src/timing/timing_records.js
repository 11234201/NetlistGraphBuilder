import { normalizeHierarchicalName, unescapeSlashes } from "./timing_names.js";

// Used both when matching reports and when bundling their port presentation.
// Keep one complete record so metrics from different bits are never combined.
export function isPreferredTimingRecord(incoming, existing, existingPoint = null) {
  const inHasSlack = Number.isFinite(incoming?.slack);
  const exHasSlack = Number.isFinite(existing?.slack);
  if (inHasSlack && exHasSlack) {
    if (incoming.slack !== existing.slack) return incoming.slack < existing.slack;
  } else if (inHasSlack !== exHasSlack) return inHasSlack;

  const inPoint = unescapeSlashes(normalizeHierarchicalName(incoming?.point ?? incoming?.fullPath));
  const exPoint = unescapeSlashes(normalizeHierarchicalName(existingPoint ?? existing?.point ?? existing?.fullPath));
  if (inPoint !== exPoint) return inPoint.localeCompare(exPoint) < 0;
  const edgeOrder = String(incoming?.edge || "").localeCompare(String(existing?.edge || ""));
  if (edgeOrder) return edgeOrder < 0;
  for (const metric of ["at", "rt", "delay", "slew"]) {
    const left = incoming?.[metric] ?? Infinity, right = existing?.[metric] ?? Infinity;
    if (left !== right) return left < right;
  }
  return Boolean(existing?.slackDerived) && !incoming?.slackDerived;
}
