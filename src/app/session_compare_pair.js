import { matchesArchivedOccurrence } from "./archived_occurrence.js";
import { sameCompareTarget } from "./compare_pair_scope.js";
import { writeProcessLogSafely } from "./processLog.js";
import { FILE_SESSION_VERSION, SESSION_CODEC_VERSION } from "../persistence/session_codec.js";

// A resume offer belongs to the exact restored document. It survives another
// refresh of Single, but cannot follow a new import or override a later Apply.
export function createSessionComparePair({ readDocument, readFingerprint, readCompare, logProcess, apply, setStatus }) {
  const offers = new WeakMap();
  const local = (document, compare) => document?.domainId === "netlist" &&
    !document.model?.provider && !compare.sourceBindings;
  function read() {
    const document = readDocument(), compare = readCompare();
    const pair = offers.get(document);
    return pair && local(document, compare) && !compare.active && !compare.leftModuleName &&
      pair.fingerprint === readFingerprint() ? pair : null;
  }
  function snapshot() {
    const document = readDocument(), compare = readCompare();
    if (!compare.active) return read();
    if (!local(document, compare) || !compare.workspaceIdentity || compare.showPath?.left || compare.showPath?.right ||
        !compare.leftModuleName || !compare.rightModuleName || !readFingerprint()) return null;
    const side = key => {
      const moduleName = compare[key + "ModuleName"];
      const occurrence = compare.occurrenceContexts?.[key];
      return { moduleName, rootModuleName: occurrence?.rootModuleName || moduleName,
        occurrencePath: [...(occurrence?.occurrencePath || [])] };
    };
    return { version: 1, fingerprint: readFingerprint(), left: side("left"), right: side("right") };
  }
  function restore(session) {
    const document = readDocument();
    if (!session?.comparePair || session.comparePathView || !local(document, readCompare())) return;
    offers.delete(document);
    try {
      const { version, fingerprint, left, right } = session.comparePair;
      if (version !== 1 || ![SESSION_CODEC_VERSION, FILE_SESSION_VERSION].includes(session.version) || session.domainId !== document.domainId ||
          session.documentId !== document.documentId || !fingerprint || session.sourceIdentity?.fingerprint !== fingerprint ||
          fingerprint !== readFingerprint()) throw new Error("Compare archive version or document changed");
      const side = item => {
        const { moduleName, rootModuleName, occurrencePath } = item || {};
        if (!moduleName || !rootModuleName || !Array.isArray(occurrencePath) ||
            !matchesArchivedOccurrence(document.model, item, moduleName)) throw new Error("Compare occurrence is unavailable");
        return Object.freeze({ moduleName, rootModuleName, occurrencePath: Object.freeze([...occurrencePath]) });
      };
      const pair = Object.freeze({ version, fingerprint, left: side(left), right: side(right) });
      if (sameCompareTarget(left, right)) {
        throw new Error("Compare requires two distinct targets");
      }
      offers.set(document, pair);
    } catch (error) {
      writeProcessLogSafely(logProcess, "warning", "persistence", "Saved Compare pair is unavailable. Continue in Single.", {
        operation: "session.restore", code: "session.compare-pair-unavailable", error, recovery: "retained-single",
        documentId: document.documentId, documentRevision: document.sourceRevision
      });
    }
  }
  function open(pair) {
    if (!pair || pair !== read()) {
      setStatus("The saved Compare pair is no longer available. Choose Compare to start a new pair.");
      return;
    }
    const document = readDocument();
    return apply({ restoredPair: pair, onCommitted: () => {
      if (offers.get(document) === pair) offers.delete(document);
    } });
  }
  return { read, open, restore, snapshot };
}
