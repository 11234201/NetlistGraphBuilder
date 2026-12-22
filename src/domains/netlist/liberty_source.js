import { LIBERTY_LIMITS } from "../../contracts/liberty.js";
import { createLibertyInterfaceExtractor } from "../../parser/liberty_interface_extractor.js";

const failure = (code, message) => Object.assign(new Error(message), { code });
const yieldControl = () => new Promise(resolve => setTimeout(resolve, 0));

function readable(input) {
  if (typeof input?.getReader === "function") return input;
  const iterator = input?.[Symbol.asyncIterator]?.();
  if (!iterator) throw failure("liberty.invalid-source", "Expected a readable Liberty byte source");
  return new ReadableStream({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close(); else controller.enqueue(next.value);
      } catch (error) { controller.error(error); }
    },
    async cancel() { await iterator.return?.(); }
  }, { highWaterMark: 0 });
}

/** Read bounded chunks, retaining only the interface of large/compressed files.
 * Small uncompressed files keep the original parser input and source positions.
 */
export async function readLibertySource(source, { name = "library.lib", signal, onProgress,
  limits = LIBERTY_LIMITS, pause = yieldControl } = {}) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(source?.size) || source.size < 0 || typeof source.open !== "function")
    throw failure("liberty.invalid-source", "Invalid Liberty file source");
  if (source.size > limits.maxSourceBytes)
    throw failure("liberty.source-limit", "Liberty source exceeds the 16 GiB limit");
  if (source.compressed && !source.decompress && typeof DecompressionStream !== "function")
    throw failure("liberty.gzip-unavailable", "This browser cannot decompress .lib.gz files");
  const extracted = source.compressed || source.size > limits.maxBytes;
  const extractor = extracted ? createLibertyInterfaceExtractor({ name }) : null;
  const parts = [], decoder = new TextDecoder(), encoder = new TextEncoder();
  let rawBytes = 0, expandedBytes = 0, retainedBytes = 0, started = performance.now();
  let stream = readable(await source.open(signal));
  stream = stream.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      signal?.throwIfAborted();
      if (!(chunk instanceof Uint8Array)) throw failure("liberty.invalid-source", "Expected byte chunks");
      rawBytes += chunk.byteLength;
      if (rawBytes > limits.maxSourceBytes || rawBytes > source.size)
        throw failure("liberty.source-limit", "Liberty source size changed or exceeds its limit");
      controller.enqueue(chunk);
    },
    flush() {
      if (rawBytes !== source.size) throw failure("liberty.source-truncated", "Liberty source ended before its declared size");
    }
  }));
  if (source.compressed) {
    // The Node host needs a strict single-member decoder. Its default gzip
    // stream also accepts concatenated members and trailing zero padding.
    stream = source.decompress ? source.decompress(stream, source.size)
      : stream.pipeThrough(new DecompressionStream("gzip"));
  }
  const reader = stream.getReader();
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  const retain = text => {
    const output = extractor ? extractor.feed(text).join("") : text;
    retainedBytes += encoder.encode(output).byteLength;
    if (retainedBytes > limits.maxBytes)
      throw failure("liberty.interface-limit", "Liberty interface exceeds the 64 MiB limit");
    if (output) parts.push(output);
  };
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      expandedBytes += value.byteLength;
      if (expandedBytes > limits.maxSourceBytes)
        throw failure("liberty.source-limit", "Expanded Liberty source exceeds the 16 GiB limit");
      for (let offset = 0; offset < value.length; offset += limits.sliceCharacters) {
        retain(decoder.decode(value.subarray(offset, offset + limits.sliceCharacters), { stream: true }));
        if (performance.now() - started >= 8) {
          onProgress?.({ phase: "read", bytes: expandedBytes, retainedBytes });
          await pause();
          signal?.throwIfAborted();
          started = performance.now();
        }
      }
    }
    retain(decoder.decode());
    extractor?.finish();
    return { text: parts.join(""), extracted, rawBytes, expandedBytes, retainedBytes };
  } finally {
    signal?.removeEventListener("abort", abort);
    // Neither stream cleanup nor a cancelled transport may replace the cause.
    try { await reader.cancel(); } catch { /* Preserve original failure. */ }
    reader.releaseLock();
  }
}
