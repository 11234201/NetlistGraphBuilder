const commandFailure = (code, message, details = {}) => Object.assign(new Error(message), { code, ...details });

/** Job-scoped lazy bytes; no paths or file handles enter the browser. */
export function createRemoteInputSource(file, jobId, readChunk, readFrame) {
  const source = file.source;
  if (source?.kind !== undefined || source?.version !== undefined) {
    if (source.kind !== "liberty" || source.version !== 1 || typeof source.compressed !== "boolean" ||
        typeof source.id !== "string" || typeof readFrame !== "function" || source.chunkBytes !== undefined)
      throw commandFailure("INVALID_INPUT_SOURCE", "Invalid file IR descriptor");
    return {
      id: source.id, size: source.size, compressed: source.compressed,
      readFrame: (index, signal) => readFrame({ id: jobId, inputId: source.id, index }, signal)
    };
  }
  if (!source || typeof source.id !== "string" || !Number.isSafeInteger(source.size) || source.size < 0 ||
      !Number.isInteger(source.chunkBytes) || source.chunkBytes < 1 || source.chunkBytes > 1024 * 1024 ||
      typeof readChunk !== "function")
    throw commandFailure("INVALID_INPUT_SOURCE", "Invalid streamed input descriptor");
  return {
    size: source.size, compressed: /\.gz$/i.test(file.name),
    async *open(signal) {
      for (let offset = 0; offset < source.size;) {
        signal?.throwIfAborted();
        const reply = await readChunk({ id: jobId, inputId: source.id, offset }, signal);
        signal?.throwIfAborted();
        const expected = Math.min(source.chunkBytes, source.size - offset);
        if (reply?.offset !== offset || typeof reply.data !== "string" || reply.data.length > 4 * Math.ceil(expected / 3))
          throw commandFailure("INVALID_INPUT_CHUNK", "Invalid streamed input chunk");
        let text;
        try { text = atob(reply.data); }
        catch (cause) { throw commandFailure("INVALID_INPUT_CHUNK", "Invalid streamed input encoding", { cause }); }
        if (text.length !== expected || reply.eof !== (offset + expected === source.size))
          throw commandFailure("INVALID_INPUT_CHUNK", "Truncated or mismatched streamed input chunk");
        const bytes = new Uint8Array(text.length);
        for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index);
        offset += bytes.length;
        yield bytes;
      }
    }
  };
}
