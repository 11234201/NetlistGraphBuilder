import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { decompressSingleGzip } from "../../tools/single_member_gzip.mjs";

const data = Buffer.from("library(test){/* 保留 UTF-8 */cell(END){}}".repeat(5000));
const member = gzipSync(data), empty = gzipSync("");
const invalid = {code:"liberty.invalid-gzip", message:"Expected one complete gzip member"};

async function unpack(bytes, width = bytes.length || 1, size = bytes.length) {
  let offset = 0;
  const input = new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(offset, offset + width));
      offset += width;
    }
  });
  const parts = [];
  try {
    for await (const block of decompressSingleGzip(input, size)) parts.push(block);
  } finally {
    assert.equal(input.locked, false);
  }
  return Buffer.concat(parts);
}

test("one gzip member accepts split optional fields, header CRC and empty payload", async () => {
  const header = Buffer.concat([member.subarray(0, 10), Buffer.from([3, 0, 1, 2, 3]),
    Buffer.from("lib.gz\0private comment\0")]);
  header[3] = 31;
  const hcrc = gzipSync(header).subarray(-8, -6);
  const all = Buffer.concat([header, hcrc, member.subarray(10)]);
  assert.deepEqual(await unpack(all, 1), data);
  assert.deepEqual(await unpack(member), data);
  assert.deepEqual(await unpack(empty, 1), Buffer.alloc(0));
  all[header.length] ^= 1;
  await assert.rejects(unpack(all, 5), invalid);
});

test("concatenated members, padding, invalid flags, damaged CRC and size never complete", async () => {
  for (const bytes of [Buffer.concat([empty, member]), Buffer.concat([member, empty]),
    Buffer.concat([empty, empty]), Buffer.concat([member, member]), Buffer.concat([member, Buffer.alloc(1)]),
    Buffer.concat([member, Buffer.alloc(32)]), member.subarray(0, 7), member.subarray(0, -1), member.subarray(0, -10)]) {
    await assert.rejects(unpack(bytes), invalid);
    await assert.rejects(unpack(bytes, 7), invalid);
  }
  for (const offset of [0, 2, 3, member.length - 8, member.length - 4]) {
    const damaged = Buffer.from(member);
    damaged[offset] ^= 128;
    await assert.rejects(unpack(damaged), invalid);
  }
  for (const delta of [-1, 1]) await assert.rejects(unpack(member, 16, member.length + delta), invalid);
});

test("invalid deflate data retains the zlib cause without returning source in its message", async () => {
  const damaged = Buffer.from(member);
  damaged[10] = 7;
  await assert.rejects(unpack(damaged), error => error.code === invalid.code &&
    error.message === invalid.message && error.cause?.code === "Z_DATA_ERROR");
});

test("an upstream byte limit error keeps its identity and releases the source reader", async () => {
  const error = Object.assign(new Error("Source size exceeded"), {code:"liberty.source-limit"});
  const source = new ReadableStream({
    start(controller) { controller.enqueue(member.subarray(0, 12)); },
    pull(controller) { controller.error(error); }
  }, {highWaterMark:0});
  const reader = decompressSingleGzip(source, member.length).getReader();
  await assert.rejects(reader.read(), cause => cause === error);
  assert.equal(source.locked, false);
});

test("backpressure bounds input reads and cancellation interrupts a pending source read", {timeout:3000}, async () => {
  const bytes = gzipSync(Buffer.alloc(1024 * 1024), {level:0});
  let offset = 0, cancelled;
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(bytes.subarray(offset, offset + 4096));
      offset += 4096;
    },
    cancel(reason) { cancelled = reason; }
  }, {highWaterMark:0});
  const reader = decompressSingleGzip(stream, bytes.length).getReader();
  assert.equal(offset, 0);
  assert.ok((await reader.read()).value.length);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(offset < bytes.length);
  await reader.cancel("stop");
  assert.equal(cancelled, "stop");
  assert.equal(stream.locked, false);

  const stalled = new ReadableStream({cancel(reason) { cancelled = reason; }});
  const second = decompressSingleGzip(stalled, bytes.length).getReader();
  const pending = second.read();
  await new Promise(resolve => setImmediate(resolve));
  await second.cancel("pending");
  assert.equal((await pending).done, true);
  assert.equal(cancelled, "pending");
  assert.equal(stalled.locked, false);
});
