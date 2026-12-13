import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { profile, readSpec } from "../../tools/profile_anchor_1m.mjs";
import { createBufferChain } from "../../tools/buffer_chain.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "anchor-1m-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = "chain.v", source = createBufferChain(8), manifest = join(root, "inputs.json");
  const name = source.match(/module\s+(\w+)/)[1];
  writeFileSync(join(root, file), source);
  const spec = { file, fileSha256: createHash("sha256").update(source).digest("hex"),
    stage: "mapped", top: name, kind: "full", names: [name],
    heapMiB: 384, rssMiB: 512, timeoutMs: 20000, shards: 1 };
  const save = () => writeFileSync(manifest, JSON.stringify({ inputs: { small: spec } }));
  save();
  return { spec, root, manifest, save };
}

test("1M input inventory rejects changed sources, quotas, missing and duplicate definitions", async t => {
  const { spec, manifest, save } = fixture(t);
  await assert.rejects(readSpec(manifest, "absent"), /Invalid input/);
  assert.equal((await readSpec(manifest, "small")).top, spec.top);
  spec.kind = "modules";
  save();
  await assert.rejects(readSpec(manifest, "small"), /quota/);
  spec.caseTimeoutMs = 10000;
  spec.names.push(spec.top);
  save();
  await assert.rejects(readSpec(manifest, "small"), /duplicate/);
  spec.names.pop();
  spec.fileSha256 = "0".repeat(64);
  save();
  await assert.rejects(readSpec(manifest, "small"), /Hash mismatch/);
});

test("1M supervised product replay excludes warmup and agrees with plain geometry and diagnostics", async t => {
  const { spec, root, manifest, save } = fixture(t);
  if (process.platform !== "linux") {
    assert.equal((await readSpec(manifest, "small")).names.length, 1);
    return;
  }
  async function run(tag, plain) {
    const output = join(root, tag);
    const summary = await profile({ manifest, key: "small", output, plain });
    const data = readFileSync(output, "utf8").trim().split("\n").map(line => JSON.parse(line));
    return { summary, data, result: data.find(row => row.event === "result") };
  }
  const measured = await run("trace", false);
  assert.equal(measured.summary.passed, 1, JSON.stringify(measured.data.slice(-3)));
  assert.equal(measured.summary.failedProcesses, 0);
  assert.equal(measured.data.filter(row => row.event === "start").length, 1);
  assert.ok(measured.data.some(row => row.phase === "orientGraph" && row.state === "leave" && row.memory.heapUsed));
  assert.equal(measured.result.stats.details.p4.candidates, 4);
  assert.ok(measured.result.stats.digestBytes.createCanonicalGraph > 0);
  const plain = await run("plain", true);
  assert.equal(plain.summary.joinMs.count, 0);
  assert.equal(plain.result.sha, measured.result.sha);
  assert.equal(plain.data.some(row => row.event === "phase"), false);
  await assert.rejects(run("trace", true), { code: "EEXIST" });
  Object.assign(spec, { names: [...spec.names, "missing"], kind: "modules", caseTimeoutMs: 10000 });
  save();
  const bad = await run("bad", true);
  assert.equal(bad.summary.failedProcesses, 1);
  assert.equal(bad.summary.failed, 2);
  assert.match(bad.data.find(row => row.event === "process").stderr, /Module inventory mismatch/);
});
