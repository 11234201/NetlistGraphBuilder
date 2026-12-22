import { commandFailure } from "./remote_file_import.js";

export function createRemoteCellConfigImport({ useCases, read, write, refresh }) {
  return async (file, options = {}) => {
    const { signal, preparedAttachment } = options;
    signal?.throwIfAborted();
    const current = read();
    const prepared = useCases.prepareImport(current, preparedAttachment ?? file.text);
    if (prepared.conflicts.length && options["on-conflict"] !== "replace") {
      throw commandFailure("CELL_CONFIG_CONFLICT", "Cell definitions already exist", { candidates:prepared.conflicts });
    }
    signal?.throwIfAborted();
    if (!preparedAttachment) {
      write(useCases.commitImport(prepared));
      return refresh(signal);
    }

    // Compute against a private proposal first. A stale or cancelled render
    // must not save settings, and a quota failure must leave the old view.
    let committed = false;
    const isCurrent = () => read() === current;
    const commit = () => {
      if (committed) return;
      signal?.throwIfAborted();
      if (!isCurrent()) throw Object.assign(new Error("Cell Config changed while importing"), { name: "AbortError" });
      write(useCases.commitImport(prepared));
      committed = true;
    };
    await refresh(signal, { cellConfig: prepared.bundle, isCurrent, commit });
    // No canvas is mounted during initial configuration.
    commit();
  };
}
