import { normalizeShowPath } from "../contracts/show_path.js";

const queryKeys = new WeakMap();
export function pathQueryKey(query) {
  if (!query) return "null";
  if (!Object.isFrozen(query) || !Object.isFrozen(query.starts) || !Object.isFrozen(query.ends) ||
      !Object.isFrozen(query.through)) return JSON.stringify(query);
  if (!queryKeys.has(query)) queryKeys.set(query, JSON.stringify(query));
  return queryKeys.get(query);
}

export function pathConditions(owner, query) {
  const cross = Boolean(query?.acrossHierarchy);
  const module = owner.diagnostic?.moduleName;
  return { scope: cross ? "cross-hierarchy" : "local", through: [...(query?.through || [])],
    rootModuleName: (cross ? query?.rootModuleName || owner.rootModuleName || module : module) ?? null };
}

// Endpoint resolution is tentative. Applying a previously confirmed query can
// run alongside new edits, but resolving an edit cannot outlive a newer one.
export function createPathDraftSession(read, activity) {
  const sides = new Map();
  let scope, side, saved, value, resolving, revision = 0;
  function cancel(target = scope) {
    if (!resolving || resolving.owner.scope !== target) return false;
    const request = resolving;
    resolving = null;
    request.abort();
    return true;
  }
  function edit(next) {
    cancel();
    revision++;
    value = next;
    return value;
  }
  function change(field, keys, remove = false) {
    const previous = value[field] || [];
    const next = { ...value, [field]: remove ? previous.filter(key => !keys.includes(key)) : [...new Set([...previous, ...keys])] };
    if (next.starts.length || next.ends.length) normalizeShowPath(next);
    return edit(next);
  }
  function matches(owner, active) {
    return !!active && owner.scope === active.scope && owner.graph === active.graph && owner.path === active.path &&
      owner.side === active.side && pathQueryKey(active.query) === saved;
  }
  function sync(owner, pending, committed = false) {
    const key = pathQueryKey(owner?.query);
    const changed = scope !== owner?.scope || side !== owner?.side;
    const changedQuery = committed || saved !== key;
    if (resolving && !matches(resolving.owner, owner)) cancel();
    if (changed || changedQuery) {
      if (changed && side) sides.set(side, { scope, saved, value });
      if (changed) cancel();
      scope = owner?.scope;
      side = owner?.side;
      saved = key;
      if (!side) sides.clear();
      const cached = changed && sides.get(side);
      const preserve = !changed && pending && key === pending.queryKey && (pending.draft !== value || pending.keepDraft);
      if (!preserve) edit(cached && cached.scope === scope && cached.saved === key ? cached.value :
        { ...owner?.query, starts: [...(owner?.query?.starts || [])], ends: [...(owner?.query?.ends || [])] });
    }
    return { changed, changedQuery };
  }
  async function resolve(owner, signal, lookup, accept) {
    cancel();
    if (signal?.aborted) throw new DOMException("Path command cancelled", "AbortError");
    const task = owner.lookup && activity && !activity.snapshot().foreground
      ? activity.begin({ operation:"show-path.resolve", title:"Resolving path endpoints", context:owner.diagnostic }) : null;
    const controller = task || new AbortController();
    const abort = () => task ? task.cancel() : controller.abort();
    const request = { owner, abort, revision };
    resolving = request;
    const current = () => resolving === request && revision === request.revision && !controller.signal.aborted &&
      !signal?.aborted && matches(owner, read());
    signal?.addEventListener("abort", abort, { once:true });
    let keys;
    try {
      keys = await lookup({ signal:controller.signal, onProgress:task?.update, isCurrent:current });
      if (!current()) throw new DOMException("Path scope changed", "AbortError");
    } catch (error) {
      if (!current()) throw new DOMException("Path request superseded", "AbortError");
      throw error;
    } finally {
      if (resolving === request) resolving = null;
      signal?.removeEventListener("abort", abort);
      task?.finish();
    }
    return accept(keys);
  }
  function snapshot(owner) {
    return { starts:[...value.starts], ends:[...value.ends], enabled:Boolean(owner.query?.enabled), side:owner.side,
      ...(value.acrossHierarchy && { acrossHierarchy:true }), ...pathConditions(owner, value) };
  }
  return { sync, edit, change, cancel, resolve, snapshot, queryKey:pathQueryKey, conditions:pathConditions,
    get value() { return value; },
    get resolving() { return Boolean(resolving); } };
}
