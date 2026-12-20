import { PATH_LEVELS_UNAVAILABLE, pathConnectionText, pathDisplayExplanation, pathReportName } from "../contracts/show_path.js";

const nameOrder = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const sorts = new Set(["longest-desc", "longest-asc", "shortest-desc", "shortest-asc", "name-asc", "name-desc"]);
const statusOrder = { known: 0, unknown: 1, unreachable: 2 };

export function defaultPathReportSort(section, path) {
  return section === "boundaries" || path?.distancesAvailable === false ? "name-asc" : section === "levels" ? "longest-asc" : "longest-desc";
}

function distance(value, status) {
  if (status !== "known") return { status, min: null, max: null };
  return Number.isFinite(value?.min) && Number.isFinite(value?.max)
    ? { status, min: value.min, max: value.max }
    : { status: "unknown", min: null, max: null };
}

// Query membership, distances from a chosen start, and canvas visibility are
// separate facts. In particular, changing the distance source does not alter
// the query's remaining distances or membership.
export function pathRowDistances(row, sourceLevels = null, section = "levels") {
  if (row.distancesAvailable === false) {
    return { from: distance(null, "unavailable"), to: distance(null, "unavailable"),
      reachable: Boolean(row.reachable), reachabilityUnknown: Boolean(row.reachabilityUnknown) };
  }
  const fromOneStart = sourceLevels && section !== "boundaries";
  const reachable = fromOneStart ? sourceLevels.values.has(row.id) : Boolean(row.reachable);
  const level = fromOneStart ? sourceLevels.values.get(row.id) : row;
  const reachabilityUnknown = !reachable && Boolean(row.reachabilityUnknown);
  return {
    from: distance(level, !reachable ? "unreachable" : !level || level.partial ? "unknown" : "known"),
    to: distance(row.toTarget, row.distanceUnknown ? "unknown" : row.toTarget ? "known" : "unreachable"),
    reachable,
    reachabilityUnknown
  };
}

function rowName(row) { return String(row.name || row.copyName || row.label || row.key || row.id || ""); }
function lexical(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function rowStatus(distances, section) {
  if (distances.reachabilityUnknown) return "unknown";
  if (distances.from.status === "unavailable") return distances.reachable ? "known" : "unreachable";
  return (section === "starts" ? distances.to : distances.from).status;
}

// Build the comparison keys once. Sorting and filtering belong to a report
// revision, never to its scroll handler. Returned rows remain source references.
export function projectPathReport({ entries, section, sourceLevels = null, sort = defaultPathReportSort(section), filter = "" }) {
  const effectiveSort = sorts.has(sort) ? sort : defaultPathReportSort(section);
  const terms = String(filter).trim().toLowerCase().split(/\s+/).filter(Boolean);
  const byName = effectiveSort.startsWith("name-") || section === "boundaries";
  const descending = effectiveSort.endsWith("-desc");
  const metric = effectiveSort.startsWith("shortest-") ? "min" : "max";
  const prepared = [];
  let total = 0, unknownCount = 0, unreachableCount = 0;
  for (const row of entries) {
    total++;
    const name = rowName(row);
    if (terms.length) {
      const searchable = [name, row.label, row.copyName, row.id, row.identity || row.key, row.displayId, row.boundary, row.description]
        .filter((value) => value != null).join(" ").toLowerCase();
      if (!terms.every((term) => searchable.includes(term))) continue;
    }
    const distances = pathRowDistances(row, sourceLevels, section);
    const primary = section === "starts" ? distances.to : distances.from;
    const status = section === "boundaries" ? "known" : rowStatus(distances, section);
    if (status === "unknown") unknownCount++;
    if (status === "unreachable") unreachableCount++;
    prepared.push({ row, name, key: String(row.key || ""), id: String(row.id || ""), displayId: String(row.displayId || ""),
      rank: statusOrder[status], value: primary[metric] });
  }
  prepared.sort((a, b) => {
    const group = a.rank - b.rank;
    if (group) return group;
    if (!byName && a.rank === 0 && a.value !== b.value) return (a.value - b.value) * (descending ? -1 : 1);
    const named = nameOrder.compare(a.name, b.name);
    if (named) return named * (byName && descending ? -1 : 1);
    return lexical(a.key, b.key) || lexical(a.id, b.id) || lexical(a.displayId, b.displayId) || lexical(a.name, b.name);
  });
  return { rows: prepared.map((entry) => entry.row), total, unknownCount, unreachableCount };
}

function tsvCell(value) { return String(value ?? "").replace(/[\t\r\n]+/g, " "); }
function distanceCell(value, metric, from = false) {
  if (value.status === "unavailable") return "—";
  return value.status === "known" ? value[metric] : value.status === "unreachable" && from ? "—" : value.status;
}

export function copyPathReport({ rows, section, sourceLevels = null, truncated = false, total = rows.length }) {
  const lines = ["# Show Path objects: path union; levels count traversed nodes, not time.",
    `# Section: ${tsvCell(section)}; from: ${tsvCell(sourceLevels?.label || "All starts")}`,
    `# Matching objects: ${rows.length} of ${total} reported objects.`];
  if (truncated) lines.push("# Endpoint list truncated. Sorting and filtering cover reported objects only.");
  if (rows[0]?.distancesAvailable === false) lines.push("# " + PATH_LEVELS_UNAVAILABLE);
  if (section === "boundaries") {
    if (rows.some(row => row.cutReason)) lines.push("# " + pathDisplayExplanation(rows));
    lines.push("Object\tCanonical ID\tDescription");
    for (const row of rows) lines.push([rowName(row), row.id || row.key || row.displayId, row.description].map(tsvCell).join("\t"));
  } else {
    lines.push("Object\tCanonical ID\tTo end shortest (levels)\tTo end longest (levels)\tFrom start shortest (levels)\tFrom start longest (levels)\tConnection");
    for (const row of rows) {
      const { from, to, reachable, reachabilityUnknown } = pathRowDistances(row, sourceLevels, section);
      lines.push([row.identity ? pathReportName(row) : rowName(row), row.id || row.key || row.displayId, distanceCell(to, "min"), distanceCell(to, "max"),
        distanceCell(from, "min", true), distanceCell(from, "max", true),
        pathConnectionText({ reachable, reachabilityUnknown })].map(tsvCell).join("\t"));
    }
  }
  return lines.join("\n");
}
