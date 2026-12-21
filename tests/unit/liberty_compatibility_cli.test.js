import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { runLibertyCompatibility } from "../../tools/check_liberty_compatibility.mjs";

const cli = fileURLToPath(new URL("../../tools/check_liberty_compatibility.mjs", import.meta.url));
const text = `library(t) {
  wire_load(w) { fanout_length(1,0); }
  cell(span) {
    pin(sourceName) { direction:input; }
    pin(Y) { direction:output; function:"sourceName"; }
  }
}`;
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "ngb-liberty-check-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const plain = join(directory, "example.lib"), gzip = plain + ".gz", bytes = gzipSync(text);
  await writeFile(plain, text);
  await writeFile(gzip, bytes);
  const entry = { collection: "libraries", path: "example.lib.gz", family: "sample",
    fileSha256: sha(bytes), contentSha256: sha(text), cells: 1 };
  return { directory, plain, gzip, entry };
}

test("offline compatibility check compares pin semantics across gzip and plain files and ignores non-library collections", async t => {
  const { directory, plain, entry } = await fixture(t);
  const inventory = { sources: [{ collection: "cases", path: "outside.lib" }, entry] };
  const { output, exitCode } = await runLibertyCompatibility(["--inventory-root=" + directory, plain], { inventory });
  assert.equal(exitCode, 0, JSON.stringify(output));
  assert.deepEqual(output.summary, { files: 2, passed: 2, failed: 0, compared: 2 });
  const [compressed, direct] = output.results;
  assert.equal(compressed.family, "sample");
  assert.equal(compressed.cells, 1);
  assert.equal(compressed.pins, 2);
  assert.equal(compressed.modelSha256, direct.modelSha256);
  assert.equal(compressed.interfaceSha256, direct.interfaceSha256);
  assert.notEqual(compressed.interfaceSha256, direct.fileSha256);
  assert.equal(compressed.contentSha256, direct.fileSha256);
  await writeFile(plain, text.replace('function:"sourceName"', 'function:"!sourceName"'));
  const changed = await runLibertyCompatibility([plain]);
  assert.equal(changed.exitCode, 0);
  assert.notEqual(changed.output.results[0].modelSha256, direct.modelSha256);
});

test("inventory checks enforce file, expanded and historical interface hashes and cell counts", async t => {
  const { directory, entry } = await fixture(t);
  const mismatch = sha("different bytes");
  for (const [overrides, message] of [
    [{ fileSha256: mismatch }, /file SHA/], [{ contentSha256: mismatch }, /content SHA/],
    [{ extraction: { interfaceSha256: mismatch } }, /interface SHA/], [{ cells: 2 }, /cell count/]
  ]) {
    const inventory = { sources: [{ ...entry, ...overrides }] };
    const result = await runLibertyCompatibility(["--inventory-root", directory], { inventory });
    assert.equal(result.exitCode, 1);
    assert.match(result.output.results[0].diagnostic.details.error.message, message);
  }
});

test("a failed file logs its original exception once, survives a broken sink and leaves later checks independent", async t => {
  const { gzip, plain } = await fixture(t);
  await writeFile(gzip, gzipSync('library(t){\n /*private body*/ wire_load(w){fanout_length(1,0\n } }'));
  const logged = [];
  const result = await runLibertyCompatibility([gzip, plain], { logProcess(_level, _phase, _message, details) {
    logged.push(details);
    throw new Error("sink unavailable");
  } });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.output.summary, { files: 2, passed: 1, failed: 1, compared: 1 });
  const { details } = result.output.results[0].diagnostic;
  assert.equal(details.operation, "liberty.compatibility");
  assert.equal(details.code, "liberty.compatibility-failed");
  assert.equal(details.fileName, gzip);
  assert.equal(details.error.code, "liberty.interface-extraction-failed");
  assert.match(details.error.message, /example\.lib\.gz:3:2:/);
  assert.equal(logged.length, 1);
  assert.ok(logged[0].error instanceof Error);
  assert.equal(details.error.stack, logged[0].error.stack);
  assert.doesNotMatch(JSON.stringify(result.output), /private body/);
  assert.equal(result.output.results[1].fileName, plain);
});

test("CLI fails with a JSON diagnostic on missing inputs", () => {
  const child = spawnSync(process.execPath, [cli], { encoding: "utf8" });
  assert.equal(child.status, 1, child.stderr);
  const { details } = JSON.parse(child.stdout).diagnostic;
  assert.equal(details.stage, "inputs");
  assert.match(details.error.message, /Usage/);
});
