import { normalizeSnapshotScope, PROVIDER_SNAPSHOT_LIMITS } from "../contracts/provider_snapshot.js";
import { PROVIDER_IMPORT_POLICY } from "../application/provider_document_loader.js";
import { createProviderSourceLookup } from "../domains/netlist/provider_focused_roots.js";
import { providerNavigationModule } from "./provider_navigation.js";
import { evaluateTimingFreshness } from "../timing/timing_freshness.js";

// Unlike annotation, Show Path and remote queries read the raw dataset.
// Check its occurrence even while the replacement overlay is still loading.
export function timingForView(source, dataset, shared = null) {
  const timing = dataset || (source.pinned || shared?.providerBinding ? null : shared);
  if (!timing?.providerBinding) return timing;
  const scope = source.scope;
  if (!scope || timing.allowCriticalHighlight === false) return null;
  const { moduleName, rootModuleName, occurrencePath } = scope;
  return evaluateTimingFreshness(scope, timing, { moduleName, rootModuleName, occurrencePath }).usable ? timing : null;
}

const bindings = new WeakMap();
const invalid = (path, message, cause) => Object.assign(new Error(`Invalid Compare snapshot source at ${path}: ${message}`,
  cause === undefined ? {} : { cause }), { code: "compare.snapshot-invalid", path });
function field(record, key, path) {
  const descriptor = record && Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) throw invalid(path, "expected a data field");
  return descriptor.value;
}
const name = value => typeof value === "string" && value.length > 0 && value.length <= PROVIDER_SNAPSHOT_LIMITS.maxStringLength;
function bindingSource(binding) {
  if (!binding || typeof binding !== "object") throw invalid("$.binding", "expected an immutable snapshot binding");
  const cached = bindings.get(binding);
  if (cached) { if (cached.error) throw cached.error; return cached; }
  try {
    const prototype = Object.getPrototypeOf(binding), keys = Reflect.ownKeys(binding);
    if (!Object.isFrozen(binding) || prototype !== Object.prototype && prototype !== null || keys.length !== 2 ||
        !keys.includes("document") || !keys.includes("scope")) throw invalid("$.binding", "expected an immutable document/scope record");
    const document = field(binding, "document", "$.binding.document"), inputScope = field(binding, "scope", "$.binding.scope");
    if (!Object.isFrozen(inputScope) || !Object.isFrozen(field(inputScope, "occurrencePath", "$.binding.scope.occurrencePath")))
      throw invalid("$.binding.scope", "expected an immutable snapshot scope and occurrence path");
    const scope = normalizeSnapshotScope(inputScope);
    if (!Object.isFrozen(document) || field(document, "domainId", "$.document.domainId") !== "netlist" ||
        !name(field(document, "documentId", "$.document.documentId")) || field(document, "sourceRevision", "$.document.sourceRevision") !== scope.sourceRevision)
      throw invalid("$.document", "document identity does not match the snapshot");
    const model = field(document, "model", "$.document.model"), modules = field(model, "modules", "$.document.model.modules"),
      provider = field(model, "provider", "$.document.model.provider");
    if (!Object.isFrozen(model) || !Array.isArray(modules) || !Object.isFrozen(modules) || !modules.length ||
        modules.length > PROVIDER_IMPORT_POLICY.maximumModules || !Object.isFrozen(provider) ||
        field(provider, "designId", "$.document.model.provider.designId") !== scope.designId ||
        field(provider, "sourceRevision", "$.document.model.provider.sourceRevision") !== scope.sourceRevision)
      throw invalid("$.document.model", "expected a bounded immutable snapshot model and matching Provider identity");
    const names = new Set();
    for (const module of modules) {
      if (!Object.isFrozen(module) || !name(module.name) || names.has(module.name) || module.providerBinding?.designId !== scope.designId ||
          module.providerBinding?.sourceRevision !== scope.sourceRevision) throw invalid("$.document.model.modules", "invalid or duplicate snapshot module identity");
      names.add(module.name);
    }
    const lookup = createProviderSourceLookup(modules);
    if (lookup(scope.rootModuleName, scope.occurrencePath).name !== scope.moduleName)
      throw invalid("$.binding.scope", "snapshot occurrence does not resolve to its canonical module");
    const result = Object.freeze({ document, modules, lookup, scope,
      sourceIdentity: JSON.stringify(["provider-snapshot", document.documentId, scope.designId, scope.sourceRevision,
        scope.moduleName, scope.rootModuleName, scope.occurrencePath]) });
    bindings.set(binding, result); return result;
  } catch (cause) {
    const error = cause?.code === "compare.snapshot-invalid" ? cause : invalid("$.binding", "snapshot binding cannot be validated", cause);
    bindings.set(binding, { error }); throw error;
  }
}

// Only this legacy projection reads the transient source bindings. Documents,
// canonical IR and the initial snapshot scope remain immutable; view navigation
// derives its own scope. Full validation is cached per immutable binding.
export function readNetlistViewSource(state, side = null) {
  if (side !== null && side !== "left" && side !== "right") throw invalid("$.side", "expected a canonical Compare side");
  const binding = side ? state.compare?.sourceBindings?.[side] : null;
  const source = binding == null ? null : bindingSource(binding);
  const document = source?.document || state.document || null;
  let modules = source?.modules || document?.model?.modules || state.design?.modules || [];
  const occurrence = side ? state.compare?.occurrenceContexts?.[side] : state.occurrenceContext;
  const moduleName = (side ? state.compare?.[side + "ModuleName"] : state.currentModule?.name) || source?.scope.moduleName || null;
  if (side && !source && document?.model?.lazy && moduleName && !modules.some(item => item.name === moduleName)) {
    const extra = providerNavigationModule(modules[0], moduleName);
    if (extra) modules = Object.freeze([...modules, extra]);
  }
  const rootModuleName = occurrence?.rootModuleName || source?.scope.rootModuleName || moduleName;
  const path = occurrence?.occurrencePath || source?.scope.occurrencePath || [];
  if (!Array.isArray(path)) throw invalid("$.view.scope", "expected an occurrence path array");
  if (source) {
    try {
      if (!name(moduleName) || !name(rootModuleName) || path.length > PROVIDER_SNAPSHOT_LIMITS.maxOccurrenceDepth ||
          path.some(part => !name(part)) || source.lookup(rootModuleName, path).name !== moduleName)
        throw invalid("$.view.scope", "view occurrence does not belong to this snapshot source");
    } catch (cause) {
      throw cause?.code === "compare.snapshot-invalid" ? cause : invalid("$.view.scope", "view occurrence does not belong to this snapshot source", cause);
    }
  }
  const scope = Object.freeze({ designId: source?.scope.designId || document?.model?.provider?.designId || null,
    sourceRevision: document?.sourceRevision || 0, moduleName, rootModuleName, occurrencePath: Object.freeze([...path]) });
  return Object.freeze({ document, modules, sourceIdentity: source?.sourceIdentity || state.sourceIdentity || null, scope, pinned: Boolean(source) });
}
