export const SHOW_PATH_POLICY = Object.freeze({
  maximumEndpoints: 32, maximumObjects: 400000, maximumReportedEndpoints: 4096, pageSize: 20,
  maximumBoundaryDiagnostics: 32
});

export const PATH_LEVELS_UNAVAILABLE = "Cross-hierarchy paths show connections only. Levels are unavailable (—).";

export function pathReferenceSummary(ids) {
  const count = new Set(ids).size;
  return count < ids.length && ids.every(Boolean)
    ? `${ids.length} endpoint references · ${count} canonical node${count === 1 ? "" : "s"}` : "";
}

export function pathDisplayExplanation(boundaries) {
  const reasons = new Set(boundaries.map(row => row.cutReason));
  const captions = [];
  if (reasons.has("path")) captions.push("Show Path input boundaries supply inputs from outside the selected path.");
  if (reasons.has("depth")) captions.push("Focused depth boundaries mark the chosen fan-in or fan-out depth.");
  if (reasons.has("budget")) captions.push("Focused budget boundaries mark the node limit.");
  if (reasons.has(undefined)) captions.push("Display boundaries mark Focused view cuts, not unresolved logic.");
  return captions.join(" ");
}

export function pathReportName(row) {
  const name = row.name && row.name !== row.label ? row.name + " → " + row.label : row.label;
  return row.identity ? name + " · " + row.identity : name;
}

export function pathDrawingLimitedOnly(path) {
  return path?.reasons?.length === 1 && path.reasons[0] === "visible-node-limit";
}

export function requirePathLevels(path) {
  if (path.distancesAvailable === false) {
    throw Object.assign(new Error(PATH_LEVELS_UNAVAILABLE), { code: "DISTANCES_UNAVAILABLE" });
  }
}

export function pathConnectionText(row) {
  return row.reachable ? "reachable" : row.reachabilityUnknown ? "unknown connection" : "unreachable";
}

export function pathError(code, message) {
  return Object.assign(new Error(message), { code: "show-path." + code });
}

export function crossHierarchyEndpointKey(ref, signalSpan = null) {
  const parts = ["hierarchy-endpoint", ref.unitId, ref.occurrencePath || [], ref.kind, ref.localId, ref.terminalId || null];
  if (signalSpan) {
    if (ref.kind !== "net" || signalSpan.signalId !== ref.localId ||
        !Number.isSafeInteger(signalSpan.left) || !Number.isSafeInteger(signalSpan.right))
      throw pathError("invalid-endpoint", "A path signal interval requires an exact net identity and safe integer bounds.");
    parts.push([signalSpan.left, signalSpan.right]);
  }
  return JSON.stringify(parts);
}

export function normalizeShowPath(value) {
  if (!value) return null;
  function side(keys = []) {
    if (!Array.isArray(keys) || keys.some((key) => typeof key !== "string" || !key)) {
      throw pathError("invalid-endpoint", "Choose an endpoint from the search results.");
    }
    const unique = [...new Set(keys)].sort();
    if (unique.length > SHOW_PATH_POLICY.maximumEndpoints) throw pathError("endpoint-limit",
      `Choose at most ${SHOW_PATH_POLICY.maximumEndpoints} endpoints on each side.`);
    return Object.freeze(unique);
  }
  const starts = side(value.starts), ends = side(value.ends);
  if (!starts.length && !ends.length) {
    if (value.enabled) throw pathError("empty-query", "Choose at least one start or end.");
    return null;
  }
  const through = value.through ?? [];
  if (!Array.isArray(through) || through.length > SHOW_PATH_POLICY.maximumEndpoints ||
      through.some(key => typeof key !== "string" || !key)) {
    throw pathError("invalid-endpoint", "Choose valid ordered through-points for the cross-hierarchy path.");
  }
  if (!value.acrossHierarchy) return Object.freeze({ enabled: value.enabled === true, starts, ends,
    ...(through.length && { through: Object.freeze([...through]) }) });
  return Object.freeze({ enabled: value.enabled === true, starts, ends, acrossHierarchy: true,
    ...(typeof value.rootModuleName === "string" && value.rootModuleName && { rootModuleName: value.rootModuleName }),
    ...(through.length && { through: Object.freeze([...through]) }) });
}

export function levelText(row) {
  if (row.distancesAvailable === false) {
    return pathConnectionText(row) + (row.displayId ? "" : " · not drawn") + " · Levels —";
  }
  const range = (min, max) => min === max ? String(min) : min + "…" + max;
  const remaining = row.distanceUnknown ? "unknown" : row.toTarget ? range(row.toTarget.min, row.toTarget.max) : "unreachable";
  const fromStart = row.min == null ? "—" : range(row.min, row.max);
  return row.distanceLabel + " " + remaining + " · From start " + fromStart + (row.partial ? " · partial" : "") +
    (row.reachabilityUnknown ? " · connection unknown" : "");
}

// Plain text shared by the visible report and SVG export. Escaping belongs to
// each output boundary; logical stops are distinct from Focused display cuts.
export function pathBoundaryReportLines(path) {
  const diagnostics = (path.boundaryDiagnostics || []).slice(0, SHOW_PATH_POLICY.maximumBoundaryDiagnostics);
  const count = path.boundaryDiagnosticCount ?? diagnostics.length;
  if (!count) return [];
  const lines = [pathDrawingLimitedOnly(path) ? "Drawing limit reached" : `Unresolved logic boundaries (${count})`];
  for (const diagnostic of diagnostics) {
    lines.push([diagnostic.label || diagnostic.nodeId, diagnostic.cellType,
      diagnostic.pin && `pin ${diagnostic.pin}`, diagnostic.reason || diagnostic.code,
      diagnostic.source && `inference: ${diagnostic.source}`].filter(Boolean).join(" · "));
  }
  if (path.boundaryDiagnosticsTruncated || count > diagnostics.length) {
    lines.push(`Showing ${diagnostics.length} of ${count} unresolved logic boundaries`);
  }
  return lines;
}
