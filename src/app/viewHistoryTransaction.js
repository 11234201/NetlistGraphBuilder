/**
 * One operation owns one history identity across synchronous work and explicitly
 * bound continuations. Async work never keeps the global capture scope active.
 * New operations and explicit navigation invalidation retire older continuations
 * before they can change the UI or publish another history snapshot.
 */
export function createViewHistoryTransaction({ commit, before = null }) {
  if (typeof commit !== "function") throw new Error("View history transaction commit is required");
  if (before !== null && typeof before !== "function") throw new Error("View history transaction before must be a function");
  let active = null;
  let nextOperationId = 1;
  let generation = 0;

  const isCurrent = (scope) => Boolean(scope && scope.generation === generation);

  function snapshot(scope, continuation = false) {
    return {
      ...scope.metadata,
      ...(scope.metadata.affectedSessionIds ? { affectedSessionIds: [...scope.metadata.affectedSessionIds] } : {}),
      ...(continuation ? { continuation: true } : {})
    };
  }

  function merge(scope, metadata = {}) {
    const { transactionId, continuation, ...values } = metadata;
    const current = scope.metadata;
    scope.metadata = {
      ...current,
      ...values,
      label: current.label || values.label,
      ...(current.affectedSessionIds || values.affectedSessionIds ? {
        affectedSessionIds: [...new Set([...(current.affectedSessionIds || []), ...(values.affectedSessionIds || [])])]
      } : {})
    };
  }

  function publish(scope, continuation) {
    if (!isCurrent(scope)) return;
    const previous = active;
    active = null;
    try { commit(snapshot(scope, continuation)); }
    finally { active = previous; }
  }

  function execute(scope, operation, continuation) {
    const previous = active;
    let result;
    active = scope;
    try { result = operation(); }
    finally { active = previous; }
    publish(scope, continuation);
    if (result && typeof result.then === "function") {
      return Promise.resolve(result).then((value) => {
        publish(scope, true);
        return value;
      });
    }
    return result;
  }

  function run(metadata = {}, operation) {
    if (typeof operation !== "function") throw new Error("View history transaction operation is required");
    if (isCurrent(active)) {
      merge(active, metadata);
      return operation();
    }
    const scope = { generation: ++generation, metadata: { transactionId: `operation:${nextOperationId++}` } };
    merge(scope, metadata);
    before?.(snapshot(scope));
    return execute(scope, operation, false);
  }

  function capture(metadata = {}) {
    if (!isCurrent(active)) return false;
    merge(active, metadata);
    return true;
  }

  function bind(callback, onStale = null) {
    if (typeof callback !== "function") throw new Error("View history continuation must be a function");
    if (onStale !== null && typeof onStale !== "function") throw new Error("Stale history continuation must be a function");
    const scope = isCurrent(active) ? active : null;
    if (!scope) return callback;
    return function (...args) {
      if (!isCurrent(scope)) return onStale?.apply(this, args);
      if (active === scope) return callback.apply(this, args);
      return execute(scope, () => callback.apply(this, args), true);
    };
  }

  function bindCurrent() {
    const scope = isCurrent(active) ? active : null;
    return () => !scope || isCurrent(scope);
  }

  function invalidate() {
    generation += 1;
  }

  return Object.freeze({ run, capture, bind, bindCurrent, invalidate, isActive: () => isCurrent(active) });
}

export function bindRenderCallbacks(transactions, options = {}, successKey = "onRendered") {
  const callbacks = { ...options, [successKey]: transactions.bind(options[successKey] || (() => {}), () => options.onCancelled?.()) };
  if (options.viewCandidate && transactions.isActive()) {
    // Pan, zoom or selection on the retained canvas may already own the
    // latest history entry. Commit after it, without replacing that entry.
    const candidate = options.viewCandidate;
    let finish = callbacks[successKey];
    callbacks[successKey] = (...args) => finish(...args);
    callbacks.viewCandidate = { ...candidate, commit: transactions.bind(candidate.commit, value =>
      transactions.run({ label: options.activityOptions?.title || "View change" }, () => {
        finish = transactions.bind(options[successKey] || (() => {}), options.onCancelled);
        return candidate.commit(value);
      })) };
  }
  if (options.isCurrent) {
    const historyCurrent = transactions.bindCurrent();
    callbacks.isCurrent = () => historyCurrent() && options.isCurrent();
  }
  for (const key of ["presentationCandidate", "navigationCandidate", "overviewCandidate"]) {
    const candidate = options[key];
    if (candidate) {
      const historyCurrent = transactions.bindCurrent();
      callbacks[key] = { ...candidate, isCurrent: () => historyCurrent() && candidate.isCurrent(),
        ...(candidate.commit && { commit: transactions.bind(candidate.commit) }) };
    }
  }
  return callbacks;
}

export function viewCommandLabel(type) {
  return {
    "selection.set": "Select object",
    "selection.clear": "Clear selection",
    "selection.reveal": "Reveal search target",
    "focus.add": "Add Focused root",
    "focus.set": "Set Focused root",
    "focus.replace": "Replace Focused roots",
    "focus.remove": "Remove Focused root",
    "focus.clear": "Clear Focused roots",
    "focus.activate": "Activate Focused root",
    "view.mode.set": "Change view mode",
    "view.depths.set": "Change Focused depth",
    "view.coneDepth.set": "Change output depth",
    "viewport.set": "Change viewport",
    "layout.policy.set": "Change layout policy",
    "presentation.policy.set": "Change presentation",
    "overrides.set": "Change layout override",
    "unit.set": "Navigate module"
  }[type] || "View command";
}
