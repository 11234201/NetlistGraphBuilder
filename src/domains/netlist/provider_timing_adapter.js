import { normalizeProviderResult, ProviderDtoError } from "../../contracts/data_provider.js";
import { crossHierarchyEndpointKey, SHOW_PATH_POLICY } from "../../contracts/show_path.js";
import { immutableSnapshot } from "../../foundation/immutable_snapshot.js";
import { deriveTimingDataset } from "../../timing/timing_freshness.js";
import { TIMING_PATH_LIMITS } from "../../timing/timingParser.js";

const toNanoseconds = Object.freeze({ s: 1e9, ns: 1, ps: 1e-3, fs: 1e-6 });
const maximumDiagnostics = 32;

// DTOs stay source data. Legacy point strings are derived from canonical
// identity, never display labels; original refs remain available on records.
export function timingOverlayToDataset(value, options = {}) {
  if (value === null || value === undefined) return null;
  const overlay = normalizeProviderResult("timing.getOverlay", value);
  const diagnostics = [], records = [], unappliedRecords = [], paths = [], subjects = new Set();
  const scopes = new Map(), factor = toNanoseconds[overlay.unit];
  const rootModuleName = options.rootModuleName || overlay.rootModuleName || overlay.moduleName;
  if (typeof rootModuleName !== "string" || !rootModuleName || rootModuleName.length > 65536)
    throw new ProviderDtoError("$.rootModuleName", "expected the canonical hierarchy root module identity");
  if (overlay.paths.length && overlay.occurrencePath.length && !options.rootModuleName && !overlay.rootModuleName)
    throw new ProviderDtoError("$.rootModuleName", "occurrence timing paths require the canonical hierarchy root module");
  const warn = (code, message, fields = {}) => {
    if (diagnostics.length < maximumDiagnostics) diagnostics.push({ severity: "warning", code, message, ...fields });
  };
  const number = (value, fieldPath) => {
    if (value === undefined) return null;
    const result = value * factor;
    if (!Number.isFinite(result)) throw new ProviderDtoError(fieldPath, "time conversion exceeds the supported numeric range");
    return result;
  };
  function recordFromDto(item, fieldPath) {
    const ref = item.objectRef;
    if (!["port", "net", "pin"].includes(ref.kind) || ref.kind !== "net" && ref.signalSpan) {
      warn("timing.provider-target-unsupported", "This timing target is retained for inspection but cannot be projected as a legacy timing point.", { fieldPath });
      unappliedRecords.push(item);
      return;
    }
    if (ref.kind === "pin" && !ref.terminalId) throw new ProviderDtoError(`${fieldPath}.objectRef.terminalId`, "pin timing requires an explicit formal pin identity");
    if (ref.moduleName !== overlay.moduleName || JSON.stringify(ref.occurrencePath) !== JSON.stringify(overlay.occurrencePath)) {
      warn("timing.provider-scope-unprojected", "A timing record outside the overlay occurrence is retained without applying it to another instance.", { fieldPath });
      unappliedRecords.push(item);
      return;
    }
    // Escaping slash content protects the instance/pin boundary. A leading
    // Verilog escape also preserves escaped scalar names such as reg[3:0].
    if (ref.kind === "net" && ref.signalSpan && ref.signalSpan.signalId !== ref.canonicalId)
      throw new ProviderDtoError(`${fieldPath}.objectRef.signalSpan.signalId`, "net timing interval must use the exact canonical net identity");
    const name = (ref.escaped ? "\\" : "") + ref.canonicalId.replaceAll("/", "\\/");
    const point = ref.kind === "pin" ? name + "/" + ref.terminalId.replaceAll("/", "\\/") : name;
    const at = number(item.arrival, fieldPath + ".arrival"), rt = number(item.required, fieldPath + ".required");
    let slack = number(item.slack, fieldPath + ".slack"), slackDerived = false;
    if (slack === null && at !== null && rt !== null) {
      slack = rt - at; slackDerived = true;
      if (!Number.isFinite(slack)) throw new ProviderDtoError(fieldPath, "derived slack exceeds the supported numeric range");
    }
    const record = { point, module: overlay.moduleName, kind: ref.kind, at, rt, slack, slackDerived, delay: null,
      slew: number(item.slew, fieldPath + ".slew"), edge: null, line: null, objectRef: ref,
      ...(item.capacitance !== undefined ? { capacitance: item.capacitance } : {}),
      ...(ref.kind === "net" && ref.signalSpan ? { signalRange: ref.signalSpan } : {}) };
    records.push(record);
    if (!scopes.has(record.module)) scopes.set(record.module, []);
    scopes.get(record.module).push(record);
    subjects.add(JSON.stringify([ref.moduleName, ref.occurrencePath, ref.canonicalId]));
  }
  overlay.records.forEach((item, index) => recordFromDto(item, `$.result.records[${index}]`));
  const pathIds = new Set();
  let pathLimitReported = false;
  overlay.paths.forEach((path, index) => {
    if (pathIds.has(path.canonicalId)) throw new ProviderDtoError(`$.result.paths[${index}].canonicalId`, "duplicate timing path identity");
    pathIds.add(path.canonicalId);
    path.points.forEach((item, pointIndex) => recordFromDto(item, `$.result.paths[${index}].points[${pointIndex}]`));
    if (paths.length >= TIMING_PATH_LIMITS.maximumPaths) {
      if (!pathLimitReported) warn("timing.provider-path-limit", "Additional Provider timing paths exceed the current frontend path budget.");
      pathLimitReported = true;
      return;
    }
    const starts = [endpoint(path.start, `$.result.paths[${index}].start`)], ends = [endpoint(path.end, `$.result.paths[${index}].end`)];
    const endpoints = new Set([...starts, ...ends]);
    const through = path.points.map((item, pointIndex) => endpoint(item.objectRef, `$.result.paths[${index}].points[${pointIndex}].objectRef`)).filter(key => !endpoints.has(key));
    if (through.length > SHOW_PATH_POLICY.maximumEndpoints) {
      warn("timing.provider-path-limit", "A Provider timing path has too many through points to open without changing its meaning.", { pathIndex: index });
      return;
    }
    const refs = [path.start, path.end, ...path.points.map(item => item.objectRef)];
    const partial = refs.some(ref => ref.kind !== "net" && ref.signalSpan !== null);
    if (partial) warn("timing.provider-path-span-unsupported", "Port/pin intervals are retained as metadata; the current path view opens the complete formal endpoint.", { pathIndex: index });
    paths.push({ id: path.canonicalId, label: path.displayName, rootModuleName, starts, ends, through,
      slack: number(path.slack, `$.result.paths[${index}].slack`), objectRefs: { start: path.start, end: path.end, points: path.points.map(item => item.objectRef) }, partial });
  });
  const providerBinding = Object.fromEntries(["designId", "sourceRevision", "staRunId", "corner", "mode", "unit", "moduleName", "occurrencePath"].map(key => [key, overlay[key]]));
  providerBinding.rootModuleName = rootModuleName;
  const dataset = immutableSnapshot({ version: "1.0", kind: "timing-dataset", format: "provider", module: overlay.moduleName,
    stage: "post_map", unit: "ns", records, paths, scopes: Object.fromEntries(scopes), recordCount: records.length,
    pathCount: paths.length, instanceCount: subjects.size, scopeCount: new Set([...scopes.keys(), ...paths.map(path => path.rootModuleName)]).size,
    providerBinding, diagnostics, unappliedRecords });
  return options.current ? deriveTimingDataset(dataset, options.current, options.expected) : dataset;
}

function endpoint(ref, fieldPath) {
  if (ref.kind === "module") throw new ProviderDtoError(fieldPath + ".kind", "module objects are not physical timing path endpoints");
  if (ref.kind === "pin" && !ref.terminalId) throw new ProviderDtoError(fieldPath + ".terminalId", "pin path endpoints require an explicit formal pin identity");
  if (ref.kind === "net" && ref.signalSpan && ref.signalSpan.signalId !== ref.canonicalId)
    throw new ProviderDtoError(fieldPath + ".signalSpan.signalId", "net path interval must use the exact canonical net identity");
  return crossHierarchyEndpointKey({ unitId: ref.moduleName, occurrencePath: ref.occurrencePath,
    kind: ref.kind === "pin" ? "cell" : ref.kind, localId: ref.canonicalId, terminalId: ref.terminalId }, ref.kind === "net" ? ref.signalSpan : null);
}
