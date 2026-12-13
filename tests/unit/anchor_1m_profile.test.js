import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { profile, readSpec } from "../../tools/profile_anchor_1m.mjs";
import { createBufferChain } from "../../tools/buffer_chain.mjs";

function fixture(t, source = createBufferChain(8)) {
  const root = mkdtempSync(join(tmpdir(), "anchor-1m-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = "chain.v", manifest = join(root, "inputs.json");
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

test("1M pivot diagnostics require safe counts, measured execution and isolated stops", async t => {
  const { spec, root, manifest, save } = fixture(t);
  const run = options => profile({ manifest, key: "small", output: join(root, "invalid"), ...options });
  for (const value of ["", "-1", "1.5", "1e2", "9007199254740992", true, null]) {
    await assert.rejects(run({ pivotAt: value }), /Invalid --pivotAt/);
    await assert.rejects(run({ stopAfterPivots: value }), /Invalid --stopAfterPivots/);
  }
  await assert.rejects(run({ stopAfterPivots: "0" }), /Invalid --stopAfterPivots/);
  await assert.rejects(run({ plain: true, pivotAt: 0 }), /cannot use --plain/);
  await assert.rejects(run({ plain: true, stopAfterPivots: 1 }), /cannot use --plain/);
  Object.assign(spec, { kind: "modules", caseTimeoutMs: 10000 });
  save();
  await assert.rejects(run({ stopAfterPivots: "3" }), /full input or --only/);
});

test("1M diagnostic CLI persists a non-power-of-two prefix before an incomplete result",
  { skip: process.platform !== "linux" }, async t => {
    // Each short branch feeds two gates one layer later than its earliest rank.
    const arms = [0, 1, 2].map(i => `
      BUF_X1 s${i} (.A(a), .Z(n${i}));
      AND2_X1 d${i} (.A1(q), .A2(n${i}), .ZN(y${i}));
      AND2_X1 e${i} (.A1(q), .A2(n${i}), .ZN(z${i}));`);
    const { spec, root, manifest, save } = fixture(t, `
      module forks(input a, output y0,z0,y1,z1,y2,z2);
      wire p, q, n0, n1, n2;
      BUF_X1 first (.A(a), .Z(p));
      BUF_X1 second (.A(p), .Z(q));
      ${arms.join("\n")}
      endmodule`);
    const read = path => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const samples = rows => rows.filter(row => row.state === "sample" && row.phase === "assignLayers");
    const output = join(root, "replay");
    const complete = await profile({ manifest, key: "small", output, pivotAt: "3" });
    const replay = read(output);
    assert.equal(complete.passed, 1, JSON.stringify(replay.slice(-3)));
    assert.deepEqual(samples(replay).map(row => row.progress.completed), [0, 1, 2, 3, 3]);
    assert.equal(samples(replay).at(-1).progress.step, "finished");
    const sample = samples(replay).at(-2);
    assert.equal(sample.progress.completed, 3);
    assert.match(sample.progress.decisionSha, /^[0-9a-f]{64}$/);
    const leave = replay.find(row => row.state === "leave" && row.phase === "assignLayers");
    assert.equal(leave.details.decisionSha, sample.progress.decisionSha);

    Object.assign(spec, { kind: "modules", caseTimeoutMs: 10000 });
    save();
    const stopped = join(root, "stopped");
    const child = spawnSync(process.execPath, ["tools/profile_anchor_1m.mjs", "--manifest", manifest,
      "--key", "small", "--output", stopped, "--provider", DEFAULT_LAYOUT_PROVIDER_ID, "--only", spec.top,
      "--pivotAt", "0", "--stopAfterPivots", "3"], { encoding: "utf8", timeout: 30000 });
    assert.equal(child.status, 1, child.stderr || child.error?.message);
    assert.equal(child.stderr, "");
    const rows = read(stopped);
    assert.equal(rows[0].pivotAt, 0);
    assert.equal(rows[0].stopAfterPivots, 3);
    const prefix = samples(rows);
    assert.deepEqual(prefix.map(row => row.progress.completed), [0, 1, 2, 3]);
    assert.deepEqual(prefix.map(row => row.progress.decisionSha),
      samples(replay).slice(0, -1).map(row => row.progress.decisionSha));
    assert.equal(prefix.at(-1).progress.decisionSha, sample.progress.decisionSha);
    assert.equal(rows.some(row => row.phase === "buildProperGraph"), false);
    const results = rows.filter(row => row.event === "result");
    assert.equal(results.length, 1);
    const [result] = results;
    assert.equal(result.ok, false);
    assert.equal(result.sha, undefined);
    assert.equal(result.stats.current, "assignLayers");
    assert.equal(result.details.operation, "benchmark.anchor-1m");
    assert.equal(result.details.moduleName, spec.top);
    assert.equal(result.details.phase, "layout");
    assert.equal(result.details.error.code, "DIAGNOSTIC_STOP");
    assert.match(result.details.error.stack, /anchor_1m_probe\.mjs/);
    assert.deepEqual(rows.at(-1).failures, { DIAGNOSTIC_STOP: 1 });
    assert.equal(rows.at(-1).ms.count, 0);
    assert.equal(rows.at(-1).failedProcesses, 0);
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
