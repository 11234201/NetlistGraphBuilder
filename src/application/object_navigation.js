// A source selection may be valid outside the drawing. Locating it must
// instead prove that this request reached the intended committed view.
export function createObjectNavigation({ readWorkspace, selectedId, describe, activate, expand }) {
  return function locate(targetId, options = {}) {
    const owner = readWorkspace();
    const target = describe(owner, targetId);
    function receipt(status, current, visible, code) {
      return { status, code, targetId, documentId: owner.document.documentId,
        sourceRevision: owner.document.sourceRevision, expanded: Boolean(target.roots),
        sessionId: current?.sessionId, visible };
    }
    if (target.code) return receipt("blocked", owner, false, target.code);
    function complete(committed) {
      const current = readWorkspace();
      if (!committed) return receipt("cancelled", null, false);
      if (current !== committed || current.document !== owner.document || selectedId() !== targetId) {
        return receipt("superseded", null, false);
      }
      const displayed = describe(current, targetId);
      if (!displayed.bounds) return receipt("blocked", current, false, displayed.code || "OBJECT_NOT_VISIBLE");
      return receipt("located", current, true);
    }
    if (!target.roots) {
      activate(targetId, target.bounds, options);
      return complete(owner);
    }
    const result = expand(target.roots, targetId, options);
    if (!result) return receipt("blocked", owner, false, "FOCUS_REJECTED");
    return result.then(complete);
  };
}
