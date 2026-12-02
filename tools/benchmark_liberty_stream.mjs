import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, stat } from "node:fs/promises";
import { join } from "node:path";
import { createLibertyLibraryService } from "../src/domains/netlist/liberty_import.js";
import { runCooperativeTask } from "../src/application/cooperative_task.js";
import { writeLargeLiberty } from "../tests/e2e/liberty_stream_fixture.mjs";

// Server-only benchmark: materialize every byte, then run the production source
// reader, incremental extractor and complete parser/model on a bounded stream.
const output = process.env.NGB_LIBERTY_STREAM_OUTPUT || "dc_runs/focused_liberty";
await mkdir(output, { recursive: true });
const dir = await mkdtemp(join(output, "stream_benchmark_"));
const sizes = (process.env.NGB_LIBERTY_STREAM_MIB || "128,1024").split(",").map(Number);
const existingSource = process.env.NGB_LIBERTY_STREAM_SOURCE;
assert.ok(!existingSource || sizes.length === 1, "A reused source needs exactly one requested size");
for (const mib of sizes) {
  assert.ok(Number.isInteger(mib) && mib >= 65 && mib <= 16384);
  const path = existingSource || join(dir, `numeric_${mib}.lib`), size = mib * 1024 ** 2;
  const generationStart = performance.now();
  const generated = existingSource ? { sizeBytes: size, reused: true } : await writeLargeLiberty(path, size);
  assert.equal((await stat(path)).size, size);
  console.log(JSON.stringify({ kind: "liberty-stream-source", mib, ...generated, path,
    generationMs: performance.now() - generationStart }));
  const readStarted = performance.now(), readCpu = process.cpuUsage();
  let fileBytes = 0, fileChunks = 0;
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    fileBytes += chunk.length; fileChunks++;
  }
  assert.equal(fileBytes, size);
  const readUsed = process.cpuUsage(readCpu);
  console.log(JSON.stringify({ kind: "liberty-stream-file-read", mib, fileBytes, chunks: fileChunks,
    elapsedMs: performance.now() - readStarted, userCpuMs: readUsed.user / 1000, systemCpuMs: readUsed.system / 1000,
    peakRss: process.resourceUsage().maxRSS * 1024, cache: "file-cache-not-cleared", path }));
  globalThis.gc?.();
  const baselineRss = process.memoryUsage().rss, started = performance.now(), cpu = process.cpuUsage();
  let observedBytes = 0, chunks = 0;
  const service = createLibertyLibraryService({ execute: runCooperativeTask });
  const library = await service.importText(undefined, { name: `numeric_${mib}.lib`, source: {
    size, async *open() {
      for await (const chunk of createReadStream(path, { highWaterMark: 256 * 1024 })) {
        observedBytes += chunk.length; chunks++; yield chunk;
      }
    }
  } });
  assert.equal(observedBytes, size);
  assert.equal(library.sourceProjection.rawBytes, size);
  assert.equal(library.sourceProjection.expandedBytes, size);
  assert.equal(library.cellCount, 2);
  assert.equal(library.cells.ODD.pins.RESULT.function, "!(X Y)");
  assert.equal(library.cells.TAIL.pins.R.function, "X ^ Y");
  assert.ok(library.sourceProjection.retainedBytes < 4096);
  const peakRss = process.resourceUsage().maxRSS * 1024;
  const used = process.cpuUsage(cpu);
  if (mib >= 1024) assert.ok(peakRss < size / 2, `Peak RSS ${peakRss} is not bounded below half the raw source`);
  console.log(JSON.stringify({ kind: "liberty-stream-benchmark", mib, ...generated, observedBytes, chunks,
    elapsedMs: performance.now() - started, baselineRss, peakRss,
    userCpuMs: used.user / 1000, systemCpuMs: used.system / 1000,
    projection: library.sourceProjection, modelBytes: Buffer.byteLength(JSON.stringify(library)), path }));
}
