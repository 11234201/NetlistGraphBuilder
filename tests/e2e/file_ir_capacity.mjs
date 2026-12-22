// Run individual capacity checks in fresh Node processes so peak RSS is attributable.
//   node tests/e2e/file_ir_capacity.mjs files|models|dense|full|concurrent|max-concurrent|wire
//   node tests/e2e/file_ir_capacity.mjs raw|gzip|retained -1|0|1
// Raw and gzip checks each feed up to 16 GiB through the extractor per run.
// Reserve several GiB of free memory for max-concurrent (four 100k-cell models).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createGzip, gzipSync } from "node:zlib";
import { Readable } from "node:stream";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createWorkbenchFiles } from "../../tools/workbench_files.mjs";
import { createBroker, catalogue } from "../../tools/workbench_broker.mjs";
import { createLibertyIrPool } from "../../tools/liberty_ir_job.mjs";
import { decompressSingleGzip } from "../../tools/single_member_gzip.mjs";
import { LIBERTY_LIMITS } from "../../src/contracts/liberty.js";
import { readLibertySource } from "../../src/domains/netlist/liberty_source.js";
import { parseLiberty } from "../../src/parser/liberty_parser.js";
import { createFileIrReader, encodeFileIrFrames, FILE_IR_LIMITS } from "../../src/foundation/file_ir_frames.js";
import { serverInputSamples, parseBrowserInput, assertEquivalentInput } from "../support/server_input_baseline.js";

const MiB = 1024 ** 2;
const offsets = [-1, 0, 1];
const marker = 'cell(TAIL){pin(A){direction:input;}pin(Y){direction:output;function:"A";}}';
const bytes = Buffer.alloc(MiB, 0x31);

function stream(buffer) {
  return { size: buffer.length, compressed: true, decompress: decompressSingleGzip, async *open() {
    for (let i = 0; i < buffer.length; i += MiB) yield buffer.subarray(i, i + MiB);
  } };
}

function* largeLibrary(size) {
  const head = "library(test){/*", tail = "*/" + marker + "}";
  yield Buffer.from(head);
  for (let rest = size - head.length - tail.length; rest > 0; rest -= MiB) {
    yield rest >= MiB ? bytes : bytes.subarray(0, rest);
  }
  yield Buffer.from(tail);
}

async function gzipBoundary(offset) {
  assert.ok(offsets.includes(offset), "gzip requires a byte offset");
  const expandedBytes = LIBERTY_LIMITS.maxSourceBytes + offset;
  const chunks = [];
  for await (const chunk of Readable.from(largeLibrary(expandedBytes)).pipe(createGzip({ level: 1 }))) chunks.push(chunk);
  const data = Buffer.concat(chunks);
  const pending = readLibertySource(stream(data), { pause: async () => {} });
  let retainedBytes;
  if (offset > 0) {
    await assert.rejects(pending, { code: "liberty.source-limit", message: /Expanded/ });
  } else {
    const output = await pending;
    assert.equal(output.rawBytes, data.length);
    assert.equal(output.expandedBytes, expandedBytes);
    assert.match(output.text, /cell\(TAIL\)/);
    assert.equal(parseLiberty(output.text).libraries.length, 1);
    retainedBytes = output.retainedBytes;
  }
  return { expandedBytes, compressedBytes: data.length, retainedBytes, rejected: offset > 0 };
}

// Reuse a single block for the raw read counter. The synthetic bytes are
// consumed by the real decoder, extractor and tail parser, without a 16 GiB file.
async function rawBoundary(offset) {
  assert.ok(offsets.includes(offset));
  const size = LIBERTY_LIMITS.maxSourceBytes + offset;
  let opened = false;
  const source = { size, async *open() {
    opened = true;
    yield* largeLibrary(size);
  } };
  const pending = readLibertySource(source, { pause: async () => {} });
  if (offset > 0) {
    await assert.rejects(pending, { code: "liberty.source-limit" });
    assert.equal(opened, false);
    return { size, rejected: true, opened };
  }
  const output = await pending;
  assert.equal(output.rawBytes, size);
  assert.equal(output.expandedBytes, size);
  assert.match(output.text, /cell\(TAIL\)/);
  assert.equal(parseLiberty(output.text).libraries.length, 1);
  return { size, rejected: false, opened, rawBytes: output.rawBytes, retainedBytes: output.retainedBytes };
}

// Newlines match the extractor's normalization. Each opaque inventory field is
// well under maxToken, so only the cumulative retained-byte limit is exercised.
async function retainedBoundary(offset) {
  assert.ok(offsets.includes(offset));
  const retainedBytes = LIBERTY_LIMITS.maxBytes + offset;
  const chunks = ["library(test){\n"];
  let remaining = retainedBytes - chunks[0].length - 2;
  for (let i = 128; i; --i) {
    const length = Math.floor(remaining / i);
    const start = 'cell(C' + i + '){\ncell_footprint:"';
    const end = '";\n}\n';
    chunks.push(start + "A".repeat(length - start.length - end.length) + end);
    remaining -= length;
  }
  chunks.push("}\n");
  const compressed = gzipSync(chunks.join(""));
  const pending = readLibertySource(stream(compressed), { pause: async () => {} });
  if (offset > 0) await assert.rejects(pending, { code: "liberty.interface-limit" });
  else {
    const output = await pending;
    assert.equal(output.expandedBytes, retainedBytes);
    assert.equal(output.retainedBytes, retainedBytes);
    assert.equal(parseLiberty(output.text).libraries.length, 1);
  }
  return { retainedBytes, compressedBytes: compressed.length, rejected: offset > 0 };
}

async function withFixture(task) {
  const base = join(process.cwd(), "dc_runs");
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, "file_ir_check_"));
  try { return await task(root, await createWorkbenchFiles([root], () => false)); }
  finally { await rm(root, { recursive: true, force: true }); }
}

async function workbenchFiles(root, files) {
  const checks = [];
  const design = "module top(); endmodule\n";
  const first = join(root, "one.v"), second = join(root, "two.v");
  async function checkAdmission(names, exceedsLimit) {
    const broker = createBroker({ files, log: { error() {} } });
    try {
      const page = await broker.handle({ version: 1, op: "join", token: broker.pair, fileIr: 1 }, false);
      assert.equal(page.fileInput, "ir-v1");
      const result = await broker.handle({ version: 1, op: "command", cwd: root,
        page: page.page, argv: ["files", "import", ...names] }, true);
      if (exceedsLimit) {
        assert.equal(result.status, "failed");
        assert.equal(result.error?.code, "FILE_LIMIT");
      } else assert.equal(result.status, "queued");
    } finally { broker.close(); }
  }
  await writeFile(first, design.padEnd(16 * MiB));
  for (const offset of offsets) {
    const size = 16 * MiB + offset;
    await writeFile(second, design.padEnd(size));
    const pending = files.read(second, true);
    if (offset > 0) await assert.rejects(pending, { code: "FILE_LIMIT" });
    else assert.equal(Buffer.byteLength((await pending).text), size);
    await checkAdmission(["two.v"], offset > 0);

    await writeFile(second, design.padEnd(8 * MiB + offset));
    await checkAdmission(["one.v", "two.v"], offset > 0);
    checks.push({ fileBytes: size, batchBytes: 24 * MiB + offset, rejected: offset > 0 });
  }
  return checks;
}

async function models() {
  const results = [];
  for (const sample of serverInputSamples()) {
    const input = await parseBrowserInput(sample);
    const options = { id: "baseline", kind: sample.kind };
    const read = createFileIrReader(options);
    let decoded, size = 0, frames = 0;
    for (const frame of encodeFileIrFrames(input, options)) {
      const text = JSON.stringify(frame);
      size += Buffer.byteLength(text);
      ++frames;
      decoded = read(JSON.parse(text));
    }
    assertEquivalentInput(decoded, input);
    results.push({ name: sample.name, sourceBytes: Buffer.byteLength(sample.text), frames, encodedBytes: size });
  }
  return results;
}

function wire() {
  const options = { id: "maximum", kind: "test" };
  const field = "x".repeat(FILE_IR_LIMITS.stringUnits);
  const fields = Array(16).fill(field);
  const read = createFileIrReader(options);
  let encodedBytes = 0, maxFrameBytes = 0, frames = 0;
  // The field data alone fills the result budget. Envelopes, tags and keys
  // must count too. The failed last frame must not publish the result.
  assert.throws(() => {
    for (const frame of encodeFileIrFrames(fields, options)) {
      const json = JSON.stringify(frame);
      const size = Buffer.byteLength(json);
      assert.equal(read(JSON.parse(json)), undefined);
      assert.equal(frame.done, false);
      encodedBytes += size;
      maxFrameBytes = Math.max(maxFrameBytes, size);
      frames++;
    }
  }, { code: "file-ir.invalid-frame", message: /frame budget/ });
  assert.ok(encodedBytes <= FILE_IR_LIMITS.totalBytes &&
    encodedBytes + FILE_IR_LIMITS.frameBytes > FILE_IR_LIMITS.totalBytes);
  return { frames, encodedBytes, maxFrameBytes, rejected: true, limits: FILE_IR_LIMITS };
}

async function workers(root, files, count, concurrency) {
  const path = join(root, "dense.lib");
  const cells = Array.from({ length: count }, (_, i) => marker.replace("TAIL", "C" + i));
  await writeFile(path, "library(test){" + cells.join("\n") + "}");
  const attach = createLibertyIrPool();
  const jobs = [];
  async function load(job, id) {
    const read = createFileIrReader({ id, kind: "liberty" });
    const digest = createHash("sha256");
    let frames = 0, encodedBytes = 0, maxFrameBytes = 0, containers = 0, slots = 0;
    for (;;) {
      const packet = await job.readFrame(frames);
      if (packet.pending) continue;
      const text = JSON.stringify(packet.frame);
      digest.update(JSON.stringify(packet.frame.tokens));
      const size = Buffer.byteLength(text);
      encodedBytes += size;
      maxFrameBytes = Math.max(size, maxFrameBytes);
      assert.ok(size <= FILE_IR_LIMITS.frameBytes);
      ++frames;
      for (const token of packet.frame.tokens) {
        if (!Array.isArray(token) || !["array", "record", "dictionary", "set", "map"].includes(token[0])) continue;
        ++containers;
        slots += token[1] * (["array", "set"].includes(token[0]) ? 1 : 2);
      }
      const model = read(JSON.parse(text));
      if (!packet.frame.done) continue;
      assert.equal(model.cellCount, count);
      assert.equal(model.cells.C0.pins.Y.function, "A");
      assert.equal(model.cells["C" + (count - 1)].pins.Y.direction, "output");
      return { frames, encodedBytes, maxFrameBytes, containers, slots, digest: digest.digest("hex") };
    }
  }
  const ids = [];
  try {
    for (let i = 0; i < concurrency + (concurrency === 4 ? 1 : 0); ++i) {
      const source = await files.openSource(path, true, catalogue.inputTransfer);
      ids.push("worker-" + i);
      jobs.push(attach(source, ids[i], false));
    }
    const pending = jobs.slice(0, concurrency).map((job, i) => load(job, ids[i]));
    if (concurrency === 4) await assert.rejects(jobs[4].readFrame(0), { code: "QUEUE_FULL" });
    const metrics = await Promise.all(pending);
    // Per-frame checksums include the job ID, so their decimal widths can differ.
    for (const result of metrics) assert.equal(result.digest, metrics[0].digest);
    return { concurrency, deniedExtraJob: concurrency === 4, cellCount: count,
      sharedSourceBytes: jobs[0].size, perJob: metrics };
  } finally { for (const job of jobs) job.close(); }
}

const [group, arg] = process.argv.slice(2);
const started = performance.now();
const usage = process.cpuUsage();
const checks = {
  gzip: () => gzipBoundary(Number(arg)), raw: () => rawBoundary(Number(arg)), retained: () => retainedBoundary(Number(arg)),
  files: () => withFixture(workbenchFiles), models, wire,
  dense: () => withFixture((root, files) => workers(root, files, 20000, 1)),
  full: () => withFixture((root, files) => workers(root, files, LIBERTY_LIMITS.maxCells, 1)),
  "max-concurrent": () => withFixture((root, files) => workers(root, files, LIBERTY_LIMITS.maxCells, 4)),
  concurrent: () => withFixture((root, files) => workers(root, files, 5000, 4))
};
assert.ok(Object.hasOwn(checks, group), "Expected a capacity check name");
const results = await checks[group]();
console.log(JSON.stringify({ group, results, node: process.version, platform: process.platform, arch: process.arch,
  elapsedMs: Math.round(performance.now() - started), cpuMicros: process.cpuUsage(usage),
  maxRssBytes: process.resourceUsage().maxRSS * 1024, status: "passed" }, null, 2));
