import { parseLibertySteps } from "../../parser/liberty_parser.js";
import { buildLibertyModelSteps } from "../../infer/liberty_model.js";
import { readLibertySource } from "./liberty_source.js";
import { readRemoteLibertyModel } from "./liberty_remote_model.js";

export function* prepareLibertyImport(text, options) {
  const parsed = yield* parseLibertySteps(text, options);
  return yield* buildLibertyModelSteps(parsed);
}

async function prepareLibrary(text, options, signal, execute) {
  const { name, onProgress, source } = options;
  if (source?.readFrame || source?.model) return readRemoteLibertyModel(source, { name, signal, onProgress, execute });
  const input = source && await readLibertySource(source, { name, signal, onProgress });
  const parseOptions = input?.extracted ? { ...options, name: `${name || "library.lib"} [interface]` } : options;
  const model = await execute(prepareLibertyImport(input ? input.text : text, parseOptions), { signal, onProgress });
  if (!input?.extracted) return model;
  return Object.freeze({ ...model, sourceProjection: Object.freeze({
    kind: "interface", fileName: name || "library.lib", rawBytes: input.rawBytes,
    expandedBytes: input.expandedBytes, retainedBytes: input.retainedBytes
  }) });
}

/** Owns the library attachment; callers get immutable data, never mutable state. */
export function createLibertyLibraryService({ execute }) {
  let snapshot = null, generation = 0, pending = null;
  const cancel = () => { generation += 1; pending?.abort(); pending = null; };
  return Object.freeze({
    read: () => snapshot,
    cancel,
    clear() { cancel(); snapshot = null; },
    async importText(text, options = {}) {
      cancel();
      const controller = new AbortController(); pending = controller;
      const request = generation;
      const abort = () => controller.abort();
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      try {
        const prepared = await prepareLibrary(text, options, controller.signal, execute);
        if (request !== generation || controller.signal.aborted) { const error = new Error("Import cancelled"); error.name = "AbortError"; throw error; }
        snapshot = prepared;
        return snapshot;
      } finally {
        options.signal?.removeEventListener("abort", abort);
        if (pending === controller) pending = null;
      }
    }
  });
}
