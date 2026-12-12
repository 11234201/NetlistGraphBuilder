import { createViewCommandHandlers } from "./view_commands.js";

// Preview query commands with the canonical reducers. This store holds a single
// unpublished revision and never notifies session listeners or persistence.
export function previewQueryCommands(current, commands) {
  let proposed = current;
  const handlers = createViewCommandHandlers({ sessions: {
    require: () => proposed,
    update(_id, decide) {
      proposed = Object.freeze({ ...proposed, ...decide(proposed) });
      return proposed;
    }
  } });
  const results = [];
  for (const command of commands) {
    const result = handlers[command.type]({ ...command, sessionId: current.sessionId });
    results.push(result);
    if (result.rejected) break;
  }
  return { results, result: results.at(-1), session: proposed };
}

// The staged input is kept separate from the live session until every mount
// can be installed. Recheck before installation, then publish exactly once.
export function createViewTransition({ signal, isCurrent, commit, discard = () => {} }) {
  let pending = true;
  let publishing = false;
  const current = () => pending && !signal?.aborted && isCurrent?.() !== false;
  function cancel() {
    if (!pending) return;
    pending = false;
    signal?.removeEventListener("abort", cancel);
    discard();
  }
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  return Object.freeze({
    isCurrent: current, cancel,
    publish(value) {
      if (publishing) return false;
      if (!current()) { cancel(); return false; }
      publishing = true;
      signal?.removeEventListener("abort", cancel);
      commit(value);
      pending = false;
      return true;
    }
  });
}
