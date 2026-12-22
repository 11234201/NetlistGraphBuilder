import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";

// zlib.crc32 was added after Node 18. Both implementations accept the
// previous chunk's checksum as the seed, including for the optional FHCRC.
const table = Uint32Array.from({length:256}, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});
const crc32 = zlib.crc32 ?? ((bytes, seed = 0) => {
  let crc = ~seed;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ table[(crc ^ bytes[i]) & 255];
  return ~crc >>> 0;
});

function invalid(cause) {
  return Object.assign(new Error("Expected one complete gzip member", {cause}), {code:"liberty.invalid-gzip"});
}

async function* payload(reader, size, info) {
  if (!Number.isSafeInteger(size) || size < 20) throw invalid();
  let block = Buffer.alloc(0), consumed = 0, crc = 0;
  async function read() {
    try { return await reader.read(); }
    catch (error) {
      info.sourceError = error;
      throw error;
    }
  }
  async function fill() {
    while (!block.length) {
      const {value, done} = await read();
      if (done) throw invalid();
      block = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
  }

  // Capture fixed fields only. Skip optional names/comments up to their NUL
  // across arbitrarily many blocks, without retaining or decoding their text.
  async function take(length, keep = false) {
    const result = keep && Buffer.alloc(length);
    for (let offset = 0; length == null || offset < length;) {
      await fill();
      const end = length == null ? block.indexOf(0) : -1;
      const part = block.subarray(0, length != null ? length - offset : end < 0 ? block.length : end + 1);
      if (keep) part.copy(result, offset);
      crc = crc32(part, crc);
      consumed += part.length;
      offset += part.length;
      block = block.subarray(part.length);
      if (end >= 0) break;
    }
    return result;
  }
  const header = await take(10, true), flags = header[3];
  if (header.readUIntBE(0, 3) !== 0x1f8b08 || flags & 0xe0) throw invalid();
  if (flags & 4) await take((await take(2, true)).readUInt16LE());
  if (flags & 8) await take(null);
  if (flags & 16) await take(null);
  if (flags & 2) {
    const expected = crc & 0xffff;
    if ((await take(2, true)).readUInt16LE() !== expected) throw invalid();
  }
  info.length = size - consumed - 8;
  if (info.length < 2) throw invalid();
  for (let left = info.length; left > 0;) {
    await fill();
    const part = block.subarray(0, left);
    yield part;
    left -= part.length;
    block = block.subarray(part.length);
  }
  info.trailer = await take(8, true);
  if (block.length) throw invalid();
  for (;;) {
    const {value, done} = await read();
    if (done) return;
    if (value.byteLength) throw invalid();
  }
}

// Node's gzip decoder accepts concatenation and padding. Inflate only the
// first DEFLATE stream and require it to end exactly eight bytes before EOF.
export function decompressSingleGzip(stream, size) {
  const reader = stream.getReader(), info = {};
  const inflate = zlib.createInflateRaw({chunkSize:65536});
  const chunks = inflate[Symbol.asyncIterator]();
  let complete, crc = 0, expanded = 0;
  function cancel(reason) {
    inflate.destroy();
    const finished = reader.cancel(reason).catch(() => {});
    reader.releaseLock();
    return finished;
  }
  return new ReadableStream({
    async pull(controller) {
      try {
        complete ??= pipeline(payload(reader, size, info), inflate).catch(error => error);
        const {value, done} = await chunks.next();
        if (!done) {
          crc = crc32(value, crc);
          expanded += value.length;
          controller.enqueue(value);
          return;
        }
        const error = await complete;
        if (error) throw error;
        if (inflate.bytesWritten !== info.length || info.trailer.readUInt32LE() !== crc ||
            info.trailer.readUInt32LE(4) !== (expanded >>> 0)) throw invalid();
        reader.releaseLock();
        controller.close();
      } catch (cause) {
        const error = info.sourceError ?? (cause?.code === "liberty.invalid-gzip" ? cause : invalid(cause));
        const finished = cancel(error);
        controller.error(error);
        await finished;
      }
    },
    cancel
  }, {highWaterMark:0});
}
