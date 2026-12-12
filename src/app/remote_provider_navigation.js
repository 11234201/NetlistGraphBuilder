import { parseFocusDepths, parseNavigationList, parseOccurrence } from "../contracts/remote_navigation.js";
import { resolveProviderNavigation } from "./provider_navigation.js";
import { checkScope, invalid, reference } from "./remote_object_queries.js";

// The provider resolves canonical roots before the normal navigation command
// tries to find them in a (possibly still empty) local module graph.
export async function runProviderNavigation(job, { providerPort, selectModule, navigation, runAnalysis, activity, isCurrent }) {
  const { name, args, opts, signal, runActivity } = job;
  const path = name === "path apply" && (opts.from !== undefined || opts.to !== undefined || opts.through !== undefined);
  const focus = name === "focus replace" && args.length === 1;
  if (!focus && !path && name !== "module open") return;
  const document = providerPort.readSource();
  if (!document?.model?.provider || !document.model.lazy) return;
  const view = providerPort.readView();
  const module = providerPort.readProviderModule?.() || document.model.modules.find(item => item.name === view.moduleName);
  const occurrence = parseOccurrence(opts.occurrence);
  const resolve = value => {
    const ref = reference(value);
    const object = ref?.objectRef ?? ref;
    // Search results carry a compact session ObjectRef alongside the typed
    // Provider reference. Only the latter retains escapes and signal spans.
    const target = ref?.providerObjectRef ?? object?.providerObjectRef ?? object;
    for (const item of new Set([ref, object, object?.providerObjectRef, target])) {
      checkScope(item, view);
      if (item?.designId && item.designId !== document.model.provider.designId)
        throw invalid("STALE_REFERENCE", "Object reference belongs to another design");
      if (item?.rootModuleName && item.rootModuleName !== view.rootModuleName ||
          occurrence && item?.occurrencePath && JSON.stringify(occurrence) !== JSON.stringify(item.occurrencePath))
        throw invalid("STALE_REFERENCE", "Object reference belongs to another hierarchy occurrence");
    }
    return target;
  };
  const depths = parseFocusDepths(opts);
  const request = { signal, commandRequestId: job.id, deferred: Boolean(opts.deferred), rootModuleName: view.rootModuleName,
    currentOccurrence: view.occurrencePath, occurrence: occurrence ?? view.occurrencePath,
    beginLookup: () => activity?.begin({ operation: "provider.hierarchy", title: "Resolving module occurrence",
      signal, context: { documentId: view.documentId, documentRevision: view.sourceRevision, sessionId: view.sessionId } }) };
  if (focus) Object.assign(request, { target: resolve(args[0]), ...depths });
  else if (path) {
    if (opts.local && opts["cross-hierarchy"]) throw invalid("INVALID_ARGUMENT", "Choose one path scope");
    Object.assign(request, { starts: parseNavigationList(opts.from).map(resolve), ends: parseNavigationList(opts.to).map(resolve),
      through: parseNavigationList(opts.through).map(resolve), acrossHierarchy: Boolean(opts["cross-hierarchy"]) });
  } else Object.assign(request, { moduleName: args[0], occurrence: undefined });
  const target = await runActivity(() => resolveProviderNavigation(module, request));
  if (!target) return;
  signal.throwIfAborted();
  // A directory RPC may outlive a refresh even when the revision is unchanged.
  const current = providerPort.readView();
  if (isCurrent?.() === false || document !== providerPort.readSource() ||
      ["documentId", "sourceRevision", "moduleName", "rootModuleName", "side", "sessionId"].some(k => view[k] !== current[k]) ||
      JSON.stringify(view.occurrencePath) !== JSON.stringify(current.occurrencePath))
    throw new DOMException("Provider navigation superseded", "AbortError");
  const { moduleName, ...options } = target;
  await runActivity(() => new Promise((resolve, reject) => {
    selectModule(moduleName, { ...options, onRendered: resolve, onFailed: reject,
      onCancelled: () => reject(new DOMException("Navigation superseded", "AbortError")) });
  }));
  signal.throwIfAborted();
  const query = { ...job, args: [], opts: {} };
  if (path) return runActivity(() => runAnalysis({ ...query, name: "path report" }));
  if (focus) return runActivity(() => navigation({ ...query, name: "focus list" }));
  return { id: moduleName, name: moduleName, active: true };
}
