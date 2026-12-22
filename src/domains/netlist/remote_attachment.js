import { adoptWorkerSnapshot } from "../../foundation/immutable_snapshot.js";
import { parseCellConfig } from "../../infer/cellConfig.js";
import { normalizeLayoutPolicy } from "../../layout/layoutPolicy.js";
import { TIMING_PATH_LIMITS } from "../../timing/timingParser.js";
import { copyGoldenSettings } from "./layout_golden.js";
import { summarizeTimingDataset } from "./timing_import.js";

const record = value => value !== null && typeof value === "object" &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const named = value => typeof value === "string" && value.length > 0;
const count = value => Number.isSafeInteger(value) && value >= 0;
const metric = value => value === null || Number.isFinite(value);
const fields = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key));

function check(valid) {
  if (!valid) throw Object.assign(new TypeError("Invalid file attachment result"), { code: "netlist.invalid-attachment" });
}

// Only compare against bounded, locally constructed summaries and policies.
function matches(value, expected) {
  if (value === expected) return true;
  if (Array.isArray(expected)) return Array.isArray(value) && value.length === expected.length &&
    expected.every((item, index) => matches(value[index], item));
  return record(expected) && record(value) && Object.keys(value).length === Object.keys(expected).length &&
    Object.keys(expected).every(key => Object.hasOwn(value, key) && matches(value[key], expected[key]));
}

function validPath(path, name) {
  const limits = TIMING_PATH_LIMITS;
  return fields(path, ["id", "label", "rootModuleName", "starts", "through", "ends", "slack", "fileName"]) &&
    path.fileName === name && named(path.id) && named(path.label) && path.label.length <= limits.maximumLabelLength &&
    (path.rootModuleName === null || named(path.rootModuleName)) && metric(path.slack) &&
    ["starts", "through", "ends"].every(key => Array.isArray(path[key]) &&
      (key === "through" || path[key].length > 0) && path[key].length <= limits.maximumEndpoints &&
      path[key].every(point => named(point) && point.length <= limits.maximumEndpointLength));
}

function* validateTiming(model, name, size) {
  const { source, timing, summary } = model;
  check(fields(model, ["source", "timing", "summary"]) && fields(source, ["name", "kind", "size"]) &&
    source.name === name && source.kind === "text" && count(source.size) && source.size <= size);
  check(fields(timing, ["kind", "version", "format", "module", "stage", "unit", "records", "paths", "scopes",
    "recordCount", "pathCount", "instanceCount", "scopeCount", "diagnostics", "fileName"]) &&
    timing.fileName === name && timing.version === "1.0" && timing.kind === "timing-dataset" &&
    ["json", "tabular"].includes(timing.format) && ["ns", "ps"].includes(timing.unit) &&
    ["pre_map", "post_map", "post_layout"].includes(timing.stage));
  const { records, paths, scopes, diagnostics } = timing;
  check(Array.isArray(records) && Array.isArray(paths) && (records.length || paths.length) &&
    timing.recordCount === records.length && timing.pathCount === paths.length &&
    paths.length <= TIMING_PATH_LIMITS.maximumPaths && Array.isArray(diagnostics) &&
    count(timing.instanceCount) && timing.instanceCount <= records.length && !!timing.instanceCount === !!records.length &&
    record(scopes) && Object.getPrototypeOf(scopes) === null);
  const offsets = new Map();
  for (const [index, row] of records.entries()) {
    check(fields(row, ["point", "module", "kind", "at", "rt", "slack", "slackDerived", "delay", "slew",
      "edge", "line", "fileName"]) && row.fileName === name && named(row.point) &&
      (row.module === null || named(row.module)) && [null, "port", "pin", "net"].includes(row.kind) &&
      [null, "r", "f"].includes(row.edge) && (row.line === null || count(row.line - 1)) &&
      typeof row.slackDerived === "boolean" && [row.at, row.rt, row.slack, row.delay, row.slew].every(metric));
    const key = row.module ?? "";
    const offset = offsets.get(key) || 0;
    check(scopes[key]?.[offset] === row);
    offsets.set(key, offset + 1);
    if (index % 256 === 255) yield;
  }
  check(Object.keys(scopes).length === offsets.size);
  for (const [key, length] of offsets) check(Array.isArray(scopes[key]) && scopes[key].length === length);
  const ids = new Set();
  for (const path of paths) {
    check(validPath(path, name) && !ids.has(path.id));
    ids.add(path.id);
    offsets.set(path.rootModuleName ?? "", 0);
  }
  check(timing.scopeCount === offsets.size);
  offsets.delete("");
  check(timing.module === (offsets.size === 1 ? offsets.keys().next().value : null));
  for (const [index, item] of diagnostics.entries()) {
    check(fields(item, ["code", "severity", "message", "line", "column", "module", "point", "pathIndex", "field", "fileName"]) &&
      item.fileName === name && named(item.code) && item.code !== "unknown-unit" && item.severity === "warning" &&
      named(item.message) && [item.line, item.column, item.pathIndex].every(n => n == null || count(n)) &&
      [item.module, item.point, item.field].every(s => s == null || typeof s === "string"));
    if (index % 256 === 255) yield;
  }
  check(matches(summary, summarizeTimingDataset(timing)));
}

function* copyGeometry(source, first, second) {
  check(source instanceof Map);
  const result = new Map();
  for (const [key, item] of source) {
    check(named(key) && fields(item, [first, second]) && Number.isFinite(item[first]) && Number.isFinite(item[second]));
    result.set(key, { ...item });
    if (result.size % 256 === 0) yield;
  }
  return result;
}

function* goldenCandidate(model) {
  const { identity, projection, display, layoutPolicy } = model;
  check(fields(model, ["moduleName", "projection", "identity", "nodePositions", "nodeSizes", "skippedAmbiguousGeometry",
    "skippedBusAdapterGeometry", "layoutPolicy", "display", "graphOverrides", "timingBadgePositions", "timingBadgeChoices"]) &&
    named(model.moduleName) && fields(identity, ["domainId", "unitId", "documentId", "sourceIdentity"]) &&
    named(identity.domainId) && named(identity.unitId) && (identity.documentId === null || named(identity.documentId)));
  const source = identity.sourceIdentity;
  check(source === null || fields(source, ["name", "size", "fingerprint"]) && named(source.name) && metric(source.size) &&
    (source.fingerprint === undefined || named(source.fingerprint)));
  check(fields(projection, ["connectionMode", "version"]) && (projection.version === undefined || Number.isInteger(projection.version)) &&
    (projection.connectionMode === undefined || typeof projection.connectionMode === "string") &&
    record(display) && record(model.graphOverrides) && record(model.timingBadgeChoices) && record(model.timingBadgePositions) &&
    named(layoutPolicy?.name) && matches(layoutPolicy, normalizeLayoutPolicy(layoutPolicy)));
  for (const key of ["skippedAmbiguousGeometry", "skippedBusAdapterGeometry"]) {
    if (Object.hasOwn(model, key)) check(count(model[key]));
  }
  const nodePositions = yield* copyGeometry(model.nodePositions, "x", "y");
  const nodeSizes = yield* copyGeometry(model.nodeSizes, "width", "height");
  const settings = copyGoldenSettings(model, Object.hasOwn(display, "showPath") ? 5 : 3);
  check(nodePositions.size || model.skippedAmbiguousGeometry || model.skippedBusAdapterGeometry ||
    settings.display.showPath?.enabled || settings.display.viewMode === "search-first");
  return { ...model, ...settings, ...structuredClone({ identity, projection, layoutPolicy }), nodePositions, nodeSizes };
}

function executeInline(steps) {
  let step;
  do { step = steps.next(); } while (!step.done);
  return step.value;
}

// Only decoded IR is accepted. The caller owns frame validation, cancellation
// and reporting the original exception once with the current job context.
export async function prepareRemoteAttachment(kind, model, { name, size, signal, execute = executeInline } = {}) {
  signal?.throwIfAborted();
  check(record(model));
  if (kind === "timing") {
    await execute(validateTiming(model, name, size), { signal });
    return adoptWorkerSnapshot(model, { signal });
  }
  if (kind === "golden") return execute(goldenCandidate(model), { signal });
  check(kind === "cell-config" && record(model.cells));
  return parseCellConfig(model);
}
