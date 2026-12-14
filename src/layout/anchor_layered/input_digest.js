// Portable SHA-256 for the synchronous, offline phase protocol. No runtime dependency.
// SHA-256 adds words modulo 2^32. Keep the table, message schedule and
// accumulators signed so compression does not mix in floating-point constants.
// Logical shifts still use >>>, independent of the word's signed value.
const constants = new Int32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);
const rotate = (value, count) => (value >>> count) | (value << (32 - count));

function compress(hash, words, view, limit) {
  for (let offset = 0; offset < limit; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getInt32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = words[i - 15], y = words[i - 2];
      const s0 = rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3);
      const s1 = rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10);
      words[i] = (words[i - 16] + s0 + words[i - 7] + s1) | 0;
    }
    let a = hash[0], b = hash[1], c = hash[2], d = hash[3];
    let e = hash[4], f = hash[5], g = hash[6], h = hash[7];
    for (let i = 0; i < 64; i++) {
      const first = (h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25))
        + (g ^ (e & (f ^ g))) + constants[i] + words[i]) | 0;
      const second = ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22))
        + ((a & b) | ((a | b) & c))) | 0;
      // Preserve simultaneous-update semantics without allocating a round array.
      h=g;g=f;f=e;e=(d+first)|0;d=c;c=b;b=a;a=(first+second)|0;
    }
    hash[0] += a; hash[1] += b; hash[2] += c; hash[3] += d;
    hash[4] += e; hash[5] += f; hash[6] += g; hash[7] += h;
  }
}

const highSurrogate = code => code >= 0xd800 && code <= 0xdbff;
const wordBase = 0x100000000;
const initial = new Int32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,
  0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const encoder = new TextEncoder();
const capacity = 4096;

// Each stream owns its state. Updates are pieces of one UTF-16 string, so
// a trailing high surrogate must wait for the next nonempty piece.
function createStream(size) {
  const storage = new ArrayBuffer(size + (8 + 64) * 4);
  const buffer = new Uint8Array(storage, 0, size);
  const view = new DataView(storage, 0, size);
  const hash = new Int32Array(storage, size, 8);
  const words = new Int32Array(storage, size + hash.byteLength, 64);
  hash.set(initial);
  let low = 0, high = 0, used = 0, pending = 0, result;

  function flush() {
    const complete = used - used % 64;
    if (!complete) return;
    compress(hash, words, view, complete);
    low += complete;
    if (low >= wordBase) { low -= wordBase; high++; }
    if (complete < used) buffer.copyWithin(0, complete, used);
    used -= complete;
  }

  function encode(text, start, end) {
    // JSON punctuation is frequently supplied as a single character.
    if (end === start + 1 && text.charCodeAt(start) < 128) {
      if (used === buffer.length) flush();
      buffer[used++] = text.charCodeAt(start);
      return;
    }
    while (start < end) {
      // Leave space for a complete UTF-8 scalar. encodeInto reports how
      // many UTF-16 code units it consumed, which may be fewer than supplied.
      if (buffer.length - used < 4) flush();
      let stop = Math.min(end, start + buffer.length - used);
      if (stop < end && highSurrogate(text.charCodeAt(stop - 1))) stop--;
      const piece = start === 0 && stop === text.length ? text : text.slice(start, stop);
      const { read, written } = encoder.encodeInto(piece, used ? buffer.subarray(used) : buffer);
      start += read;
      used += written;
    }
  }

  function update(text) {
    if (result) throw new Error('Digest already finalized');
    if (typeof text !== 'string') throw new TypeError('Expected a string digest fragment');
    if (!text.length) return stream;
    let start = 0, end = text.length;
    if (pending) {
      const first = text.charCodeAt(0);
      if (first >= 0xdc00 && first <= 0xdfff) {
        encode(String.fromCharCode(pending, first), 0, 2);
        start++;
      } else encode('\ufffd', 0, 1);
      pending = 0;
    }
    if (highSurrogate(text.charCodeAt(end - 1))) pending = text.charCodeAt(--end);
    encode(text, start, end);
    return stream;
  }

  function digest() {
    if (result) return result;
    if (pending) { encode('\ufffd', 0, 1); pending = 0; }
    flush();
    const end = used < 56 ? 64 : 128;
    buffer[used] = 0x80;
    buffer.fill(0, used + 1, end - 8);
    // The compressed byte count is 64-byte aligned. The remaining 0..63
    // bytes fit in the low word. Shift the word pair to obtain the bit count.
    const last = low + used;
    view.setUint32(end - 8, (high << 3) | (last >>> 29));
    view.setUint32(end - 4, last << 3);
    compress(hash, words, view, end);
    result = 'sha256:';
    for (let i = 0; i < hash.length; i++) {
      const word = hash[i];
      result += hex[word >>> 24] + hex[(word >>> 16) & 255] + hex[(word >>> 8) & 255] + hex[word & 255];
    }
    return result;
  }

  const stream = { update, digest,
    // UTF-8 size if finalized now, including a possible replacement character.
    get bytes() { return high * wordBase + low + used + (pending ? 3 : 0); }
  };
  return stream;
}

export function createInputDigest() {
  return createStream(capacity);
}

export function inputDigest(text) {
  const value = text === undefined ? '' : `${text}`;
  // Two blocks suffice for finalization even for small one-shot digests.
  return createStream(value.length <= 128 ? 128 : capacity).update(value).digest();
}
