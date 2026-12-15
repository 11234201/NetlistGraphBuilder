import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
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

async function replayCase({ root, manifest }, tag, plain) {
  const output = join(root, tag);
  const summary = await profile({ manifest, key: "small", output, plain });
  const data = readFileSync(output, "utf8").trim().split("\n").map(line => JSON.parse(line));
  return { summary, data, result: data.find(row => row.event === "result") };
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

const pair = `
  module alpha(input a, output y); BUF_X1 first (.A(a),.Z(y)); endmodule
  module beta(input b, output z); BUF_X1 second (.A(b),.Z(z)); endmodule`;

test("1M shard attempts stamp receipt and close on the parent clock and keep independent retries separate",
  { skip: process.platform !== "linux" }, async t => {
    const input = fixture(t, pair);
    Object.assign(input.spec, { kind: "modules", names: ["alpha", "beta"], shards: 2, caseTimeoutMs: 10000 });
    input.save();
    const { data, summary } = await replayCase(input, "shards", true);
    assert.equal(summary.passed, 2, JSON.stringify(summary));
    assert.equal(data[0].v8, process.versions.v8);
    assert.ok(Number.isFinite(data[0].preflightMs) && data[0].preflightMs >= 0);
    for (const [shard, name] of input.spec.names.entries()) {
      const rows = data.filter(row => row.shard === shard);
      assert.deepEqual(rows.map(row => row.event), ["ready", "start", "result", "done", "process"]);
      const [ready, start, result, done, end] = rows;
      assert.ok(end.pid > 0 && rows.every(row => row.pid === end.pid && row.attempt === 1));
      assert.equal(end.deadlineMs, input.spec.timeoutMs);
      assert.equal(start.name, name);
      assert.equal(result.name, name);
      assert.equal(start.caseDeadlineMs, start.processMs + input.spec.caseTimeoutMs);
      assert.equal(result.caseDeadlineMs, start.caseDeadlineMs);
      assert.ok(0 <= ready.processMs && ready.processMs <= start.processMs && start.processMs <= result.processMs);
      assert.ok(result.processMs < result.caseDeadlineMs && result.processMs <= done.processMs);
      assert.ok(done.processMs <= end.elapsedMs && end.elapsedMs < end.deadlineMs);
    }
    const output = join(input.root, "independent");
    const options = { manifest: input.manifest, key: "small", output, plain: true, timeoutMs: "30000" };
    await assert.rejects(profile(options), /require --only/);
    assert.equal((await profile({ ...options, only: "beta" })).passed, 1);
    const rows = readFileSync(output, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(rows[0].spec.shards, 1);
    assert.equal(rows[0].spec.heapMiB, input.spec.heapMiB);
    assert.equal(rows[0].spec.rssMiB, input.spec.rssMiB);
    assert.equal(Object.hasOwn(rows[0].spec, "caseTimeoutMs"), false);
    assert.equal(rows[2].caseDeadlineMs, null);
    assert.equal(rows[3].caseDeadlineMs, null);
    assert.equal(rows[5].deadlineMs, 30000);
    assert.equal(rows[3].sha, data.find(row => row.event === "result" && row.name === "beta").sha);
  });

test("1M resumes only unstarted modules and rejects stale worker metadata or cancellation without a retry",
  { skip: process.platform !== "linux" }, t => {
    const { manifest, root, spec, save } = fixture(t, pair);
    Object.assign(spec, { kind: "modules", names: ["alpha", "beta"], caseTimeoutMs: 10000 });
    save();
    const preload = join(root, "first_worker.mjs");
    // Replace only the first child. A resumed shard must use the real worker,
    // recheck the complete inventory and start with beta.
    writeFileSync(preload, `
      import cp from "node:child_process";
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { spawn } = cp, { appendFileSync } = fs;
      cp.spawn = (cmd, args, options) => {
        const job = JSON.parse(args[2]);
        if (job.names[0] === "beta") {
          if (process.env.SCENARIO === "sink") return spawn(cmd, ["-e", "setInterval(() => {}, 1000)"], options);
          return spawn(cmd, args, options);
        }
        const rows = [{ event: "ready", modules: 2, provider: job.providerId },
          { event: "start", name: job.names[0] }];
        if (process.env.SCENARIO === "stale") rows.push({ event: "result", name: "alpha", attempt: 9 });
        const body = "for (const row of " + JSON.stringify(rows) + ") console.log(JSON.stringify(row));";
        return spawn(cmd, ["-e", body + "process.exitCode = 7;"], options);
      };
      fs.appendFileSync = (file, line) => {
        if (process.env.SCENARIO === "sink" && JSON.parse(line).shard === 0) throw new Error("failed shard write");
        appendFileSync(file, line);
        if (process.env.SCENARIO === "cancel" && JSON.parse(line).event === "start") process.emit("SIGTERM");
      };
      syncBuiltinESMExports();
    `);
    for (const scenario of ["resume", "stale", "cancel", "sink"]) {
      if (scenario === "sink") {
        spec.shards = 2;
        save();
      }
      const output = join(root, scenario);
      const child = spawnSync(process.execPath, ["--import", preload, "tools/profile_anchor_1m.mjs",
        "--manifest", manifest, "--key", "small", "--plain", "--output", output],
        { encoding: "utf8", timeout: 30000, env: { ...process.env, SCENARIO: scenario } });
      assert.equal(child.status, scenario === "cancel" ? 143 : 1, child.stderr || child.error?.message);
      const rows = readFileSync(output, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const attempts = rows.filter(row => row.event === "process");
      const [failed] = attempts;
      if (scenario === "sink") {
        assert.equal(JSON.parse(child.stderr).error.message, "failed shard write");
        assert.equal(failed.shard, 1);
        assert.equal(failed.failure, "cancelled");
        assert.equal(failed.details, null);
        assert.equal(failed.signal, "SIGKILL");
        continue;
      }
      assert.equal(child.stderr, "");
      assert.equal(failed.failure, { resume: "exit", stale: "event-error", cancel: "cancelled" }[scenario]);
      assert.equal(failed.activeName, "alpha");
      assert.deepEqual(rows.filter(row => row.event === "interrupted").map(row => [row.attempt, row.pid, row.name]),
        [[1, failed.pid, "alpha"]]);
      if (scenario === "cancel") assert.equal(failed.details, null);
      if (scenario === "stale") assert.match(failed.details.error.stack, /Unexpected worker timing or attempt/);
      const resumed = scenario === "resume";
      assert.deepEqual(attempts.map(row => row.attempt), resumed ? [1, 2] : [1]);
      assert.deepEqual(rows.filter(row => row.event === "result").map(row => [row.name, row.attempt, row.pid]),
        resumed ? [["beta", 2, attempts[1].pid]] : []);
      assert.deepEqual(rows.at(-1).missing, resumed ? [] : ["beta"]);
      assert.equal(rows.at(-1).failedProcesses, 1);
      assert.equal(rows.at(-1).passed, resumed ? 1 : 0);
    }
  });

test("1M worker reports incomplete physical wires once at verification and publishes no fingerprint", async t => {
  const { root, manifest, spec } = fixture(t);
  const preload = join(root, "bad_wire.mjs");
  // Keep the worker's warmup intact. Only damage the measured case.
  writeFileSync(preload, `
    import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) {
      if (!url.endsWith("/tools/anchor_1m_graph.mjs")) return next(url, context);
      return { shortCircuit: true, format: "module", source: \`
        export * from "./anchor_1m_graph.mjs?real";
        import { runProduct as run } from "./anchor_1m_graph.mjs?real";
        let warmup = true;
        export async function runProduct(...args) {
          const layout = await run(...args);
          if (warmup) { warmup = false; return layout; }
          const [route, ...rest] = layout.wireRoutes;
          return { ...layout, wireRoutes: [{ ...route, segments: [] }, ...rest] };
        }\` };
    } });
  `);
  const job = { spec: await readSpec(manifest, "small"), names: spec.names, plain: true,
    providerId: DEFAULT_LAYOUT_PROVIDER_ID };
  const proc = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, "tools/anchor_1m_worker.mjs", JSON.stringify(job)],
    { encoding: "utf8", timeout: spec.timeoutMs });
  assert.equal(proc.status, 0, proc.stderr || proc.error?.message);
  const events = proc.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(events.map(row => row.event), ["ready", "start", "result", "done"]);
  const row = events[2];
  assert.equal(row.ok, false);
  assert.equal(row.sha, undefined);
  assert.equal(row.code, "invalid-physical-wire");
  assert.equal(row.details.operation, "benchmark.anchor-1m");
  assert.equal(row.details.phase, "verify");
  assert.equal(row.details.moduleName, spec.top);
  assert.equal(row.details.provider, DEFAULT_LAYOUT_PROVIDER_ID);
  assert.equal(row.details.error.code, row.code);
  assert.equal(row.details.error.diagnostic.reason, "geometry");
  assert.match(row.details.error.diagnostic.wireId, /^wire:/);
  assert.match(row.details.error.stack, /verifyWire/);
});

test("1M diagnostic timeline preserves output and measures per-case phase read and write costs",
  { skip: process.platform !== "linux" }, async t => {
    const input = fixture(t);
    const options = { manifest: input.manifest, key: "small", output: join(input.root, "timeline"), timeline: true };
    await assert.rejects(profile({ ...options, plain: true }), /requires a diagnostic/);
    assert.equal((await profile(options)).passed, 1);
    const data = readFileSync(options.output, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const phases = data.filter(row => row.event === "phase");
    const result = data.find(row => row.event === "result");
    const worker = data.find(row => row.event === "process");
    const proper = phases.filter(row => row.phase === "buildProperGraph" && row.state === "sample"
      && row.component === 0).map(row => row.progress);
    assert.deepEqual(proper.map(row => row.step), ["checkedP2", "checkedRecords", "endpoints", "expected",
      "predictedLayers", "built", "nodesSorted", "edgesSorted", "layers", "sorted", "validated", "frozen"]);
    assert.equal(proper[4].maxWidth, proper[8].maxWidth);
    assert.equal(proper[4].layers, proper[8].layers);
    assert.ok(proper[4].maxWidth > 0);
    assert.equal(proper[4].ports, proper[2].ports + 2 * (proper[3].ordinary + proper[3].inverted));
    assert.equal(worker.writes.records, data.indexOf(worker) - 1);
    assert.ok(worker.writes.appendMs >= 0 && worker.procfs.mapsReads > 0);
    assert.ok(data.some(row => row.event === "memory" && row.shard === 0 && row.maps > 0));
    assert.equal(result.sampling.samples, phases.length);
    assert.equal(result.sampling.readMs, phases.reduce((sum, row) => sum + row.memory.readMs, 0));
    assert.ok(result.sampling.writeMs >= phases.at(-1).sampling.writeMs);
    for (const [i, row] of phases.entries()) {
      assert.equal(row.sampling.samples, i + 1);
      assert.ok(row.memory.spaces.old_space.used >= 0 && row.memory.readMs >= 0);
      assert.ok(i === 0 || row.sampling.writeMs >= phases[i - 1].sampling.writeMs);
    }
    const plain = await replayCase(input, "plain", true);
    assert.equal(result.sha, plain.result.sha);
    assert.equal(plain.result.sampling, undefined);
    assert.ok(!plain.data.some(row => row.event === "memory"));
  });

test("1M projection checkpoints only instrument full timelines and preserve the vector result",
  { skip: process.platform !== "linux" }, async t => {
    const input = fixture(t, readFileSync("tests/fixtures/multibit/01_vector_mux.v", "utf8"));
    const projection = rows => rows.filter(row => row.phase === "projectNetlistBuses");
    const trace = async tag => {
      const output = join(input.root, tag);
      const summary = await profile({ manifest: input.manifest, key: "small", output, timeline: true });
      assert.equal(summary.passed, 1, JSON.stringify(summary));
      return readFileSync(output, "utf8").trim().split("\n").map(line => JSON.parse(line));
    };
    const all = await trace("full");
    const measured = projection(all);
    assert.equal(measured[0].state, "enter");
    assert.equal(measured.at(-1).state, "leave");
    assert.equal(measured[1].progress.step, "eligible");
    assert.equal(measured.at(-2).progress.step, "nodeTable");
    const sha = all.find(row => row.event === "result").sha;
    for (const plain of [false, true]) {
      const other = await replayCase(input, "standard-" + plain, plain);
      assert.deepEqual(projection(other.data).map(row => row.state), plain ? [] : ["enter", "leave"]);
      assert.equal(other.result.sha, sha);
    }
    Object.assign(input.spec, { kind: "modules", caseTimeoutMs: 10000 });
    input.save();
    assert.deepEqual(projection(await trace("module")).map(row => row.state), ["enter", "leave"]);
  });

test("1M CLI preserves the first timeline sink failure when publishing the exit also fails",
  { skip: process.platform !== "linux" }, t => {
    const { manifest, root } = fixture(t);
    const preload = join(root, "quota.mjs");
    writeFileSync(preload, `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      let count = 0;
      fs.appendFileSync = () => { throw Object.assign(new Error("sample " + (++count),
        { cause: new Error("quota") }), { code: "ENOSPC" }); };
      syncBuiltinESMExports();
    `);
    const child = spawnSync(process.execPath, ["--import", preload, "tools/profile_anchor_1m.mjs",
      "--manifest", manifest, "--key", "small", "--timeline", "--output", join(root, "full")],
    { encoding: "utf8", timeout: 30000 });
    assert.equal(child.status, 1, child.stderr || child.error?.message);
    const row = JSON.parse(child.stderr);
    assert.equal(row.operation, "benchmark.anchor-1m");
    assert.equal(row.error.message, "sample 1");
    assert.equal(row.error.code, "ENOSPC");
    assert.equal(row.error.cause.message, "quota");
    assert.match(row.error.stack, /appendFileSync/);
  });

test("1M timeline hashes the small-component sequence and flushes the tail before packing",
  { skip: process.platform !== "linux" }, async t => {
    const ids = Array.from({ length: 9 }, (_, i) => i);
    const input = fixture(t, `module forks(${ids.map(i => "input x" + i + ", output y" + i)});
      ${ids.map(i => "BUF_X1 buf" + i + " (.A(x" + i + "),.Z(y" + i + "));").join("\n")}
      endmodule
      module single(input x, output y);
      BUF_X1 lone (.A(x),.Z(y));
      endmodule`);
    Object.assign(input.spec, { kind: "modules", names: ["forks", "single"], caseTimeoutMs: 10000 });
    input.save();
    const original = await replayCase(input, "trace", false);
    const output = join(input.root, "timeline");
    const measured = await profile({ manifest: input.manifest, key: "small", output, timeline: true });
    assert.equal(measured.passed, 2);
    const rows = readFileSync(output, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const result = rows.find(row => row.event === "result");
    assert.equal(result.sha, original.result.sha);
    const samples = rows.filter(row => row.phase === "smallComponents");
    assert.deepEqual(samples.map(row => row.progress.restored), [1, 2, 4, 7]);
    assert.ok(rows.indexOf(samples.at(-1)) < rows.findIndex(row => row.phase === "packComponents"));
    const digest = createHash("sha256"), counts = {};
    for (const row of original.data.filter(row => row.component >= 2 && row.state !== "sample")) {
      digest.update(JSON.stringify([row.component, row.phase, row.state, row.nodes, row.edges, row.digest]) + "\n");
      const key = row.phase + "." + row.state;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    const last = samples.at(-1).progress;
    assert.equal(last.sha, digest.digest("hex"));
    assert.deepEqual(last.counts, counts);
    assert.equal(last.events, Object.values(counts).reduce((a, b) => a + b, 0));
    assert.deepEqual(last, result.stats.smallComponents);
    assert.equal(last.counts["validateRoutes.leave"], 7);
    assert.equal(original.result.stats.smallComponents, undefined);
    const second = rows.filter(row => row.event === "result")[1];
    assert.equal(second.name, "single");
    assert.equal(second.stats.smallComponents, undefined);
    const after = rows.slice(rows.indexOf(result) + 1);
    const phases = after.filter(row => row.event === "phase");
    assert.equal(phases[0].sampling.samples, 1);
    assert.equal(phases[0].sampling.writeMs, 0);
    assert.equal(second.sampling.samples, phases.length);
    for (const sample of after.filter(row => row.event === "memory" && row.last)) {
      assert.ok(phases.some(phase => phase.processMs === sample.last.processMs && phase.phase === sample.last.phase));
    }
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
    assert.equal(rows.some(row => row.phase === "assignLayers" && row.state === "leave"), false);
    const subsequent = ["validateP2", "buildProperGraph", "packComponents", "verifyProduct"];
    assert.equal(rows.some(row => subsequent.includes(row.phase)), false);
    const results = rows.filter(row => row.event === "result");
    assert.equal(results.length, 1);
    const [result] = results;
    assert.equal(result.ok, false);
    assert.equal(result.sha, undefined);
    assert.equal(result.stats.current, "assignLayers");
    assert.equal(result.stats.details.p2?.validatedComponents ?? 0, 0);
    assert.equal(result.details.operation, "benchmark.anchor-1m");
    assert.equal(result.details.moduleName, spec.top);
    assert.equal(result.details.phase, "layout");
    assert.equal(result.details.error.code, "DIAGNOSTIC_STOP");
    assert.match(result.details.error.stack, /anchor_1m_probe\.mjs/);
    assert.deepEqual(rows.at(-1).failures, { DIAGNOSTIC_STOP: 1 });
    assert.equal(rows.at(-1).ms.count, 0);
    assert.equal(rows.at(-1).failedProcesses, 0);
  });

test("1M progress separates expansion estimates, completed components, packing and product verification",
  { skip: process.platform !== "linux" }, async t => {
    // The branch from a to the AND bypasses two buffers. The other component has no long edges.
    const input = fixture(t, `
      module separate(input a, b, output y, z);
      wire n, p;
      BUF_X1 first (.A(a), .Z(n));
      BUF_X1 second (.A(n), .Z(p));
      AND2_X1 gate (.A1(p), .A2(a), .ZN(y));
      BUF_X1 other (.A(b), .Z(z));
      endmodule`);
    const { data, summary, result } = await replayCase(input, "trace", false);
    assert.equal(summary.passed, 1, JSON.stringify(data.slice(-3)));
    assert.equal(summary.failedProcesses, 0);
    const phases = data.filter(row => row.event === "phase");
    const { elapsedMs } = data.find(row => row.event === "process");
    let previous = 0;
    for (const { processMs } of phases) {
      assert.ok(Number.isFinite(processMs) && previous <= processMs && processMs <= elapsedMs);
      previous = processMs;
    }
    const componentPhases = ["assignLayers", "buildProperGraph", "orderAnchorLayers", "restoreLogicalEdges"];
    const milestones = phases.filter(row => row.phase === "verifyProduct" ||
      (row.state === "leave" && (componentPhases.includes(row.phase) || row.phase === "packComponents")));
    assert.deepEqual(milestones.map(row => componentPhases.includes(row.phase)
      ? [row.component, row.phase] : [row.phase, row.state]), [
      ...[0, 1].flatMap(index => componentPhases.map(phase => [index, phase])),
      ["packComponents", "leave"], ["verifyProduct", "enter"], ["verifyProduct", "leave"]
    ]);
    assert.equal(result.stats.components, 2);
    assert.equal(result.stats.details.p2.validatedComponents, 2);
    for (const phase of ["packComponents", "buildWireRoutes"]) {
      const records = phases.filter(row => row.phase === phase);
      assert.ok(records.length >= 2 && records.every(row => row.component === -1));
    }
    const verified = milestones.at(-1);
    assert.ok(Number.isFinite(verified.ms) && verified.ms >= 0);
    assert.equal(verified.nodes, result.nodes);
    assert.equal(verified.edges, result.edges);
    assert.ok(verified.wires > 0);
    let sweeps = 0;
    for (const component of [0, 1]) {
      const [layered, expanded, ordered] = milestones.filter(row => row.component === component);
      const sharedAt = phase => phases.find(row => row.component === component
        && row.phase === phase && row.state === "enter").shared;
      const original = sharedAt("preparePortGeometry");
      assert.equal(original.nodes, original.samples);
      assert.equal(original.ports, original.sampledPorts);
      assert.ok(original.arrays.includes("nodes"));
      const shared = sharedAt("prepareSelfLoops");
      assert.deepEqual(sharedAt("placeNodes"), shared); // Neither component has loops.
      assert.deepEqual(shared.arrays.filter(k => k !== "nodes"),
        ["edges", "layers", "chains", "logicalEdges", "mergeEquivalences"]);
      assert.equal(shared.samples, original.samples);
      assert.equal(shared.sampledPorts, original.sampledPorts);
      // Measured ports carry their exact offsets. A dummy's first (WEST)
      // port changes to -0, requiring a new port array and node.
      assert.ok(shared.portArrays >= shared.samples - (expanded.nodes - layered.nodes));
      assert.equal(shared.ports, shared.portArrays);
      assert.ok(shared.nodes <= shared.portArrays && shared.portArrays <= shared.samples);
      if (component === 0) assert.ok(!shared.arrays.includes("nodes"));
      assert.ok(Number.isSafeInteger(ordered.sweeps) && ordered.sweeps > 0);
      assert.ok(Number.isSafeInteger(ordered.crossings) && ordered.crossings >= 0);
      sweeps += ordered.sweeps;
      const ordering = phases.filter(row => row.component === component && row.phase === "orderAnchorLayers"
        && row.state === "sample").map(row => row.progress);
      assert.equal(ordering[0].pass, "baseline");
      assert.equal(ordering[0].completed, 0);
      assert.equal(ordering[1].completed, 1);
      assert.ok(ordering.at(-1).completed <= ordered.sweeps);
      const placement = phases.filter(row => row.component === component && row.phase === "placeNodes"
        && row.state === "sample").map(row => row.progress);
      const directions = placement.filter(row => row.step === "direction").map(row => row.direction);
      assert.deepEqual(directions, ["RIGHTDOWN", "RIGHTUP", "LEFTDOWN", "LEFTUP"]);
      assert.deepEqual(placement.map(row => row.step), [
        "preValidateMs", "endpoints", "rows", "incident", "portOrder", "neighbors", "neighborhoodMs",
        ...directions.flatMap(() => ["matched", "aligned", "roots", "blocks", "classShifts", "deferred", "direction"]),
        "balanceMs", "writeMs", "postValidateMs", "freezeMs"
      ]);
      const endpoints = placement.find(row => row.step === "endpoints");
      assert.equal(placement.find(row => row.step === "incident").completed, expanded.edges);
      assert.equal(endpoints.longNodes + endpoints.longPorts, 0);
      assert.ok(endpoints.longest > 0);
      for (const direction of directions) {
        const steps = placement.filter(row => row.direction === direction);
        assert.equal(steps[1].completed, steps[2].completed);
        assert.equal(steps[2].completed, steps[3].completed);
        assert.equal(steps[1].ms, steps.at(-1).alignMs);
      }
      const samples = phases.filter(row => row.component === component && row.phase === "buildProperGraph"
        && row.state === "sample" && ["expected", "built", "validated"].includes(row.progress.step));
      assert.deepEqual(samples.map(row => row.progress.step), ["expected", "built", "validated"]);
      assert.ok(phases.indexOf(layered) < phases.indexOf(samples[0]));
      assert.ok(phases.indexOf(samples.at(-1)) < phases.indexOf(expanded));
      const dummies = component === 0 ? 2 : 0;
      for (const { progress } of samples) {
        assert.equal(progress.nodes, layered.nodes + dummies);
        assert.equal(progress.edges, layered.edges + dummies);
        assert.equal(progress.chains, layered.edges);
      }
      assert.equal(expanded.nodes, layered.nodes + dummies);
      assert.equal(expanded.edges, layered.edges + dummies);
    }
    assert.equal(result.stats.sweeps, sweeps);
    const plain = await replayCase(input, "plain", true);
    assert.equal(plain.summary.passed, 1);
    assert.equal(plain.summary.failedProcesses, 0);
    assert.equal(plain.data.some(row => row.event === "phase"), false);
    assert.equal(plain.result.sha, result.sha);
  });

test("1M failed verification retains the original cause and never publishes geometry or a completed phase", async t => {
  const { manifest } = fixture(t);
  const spec = await readSpec(manifest, "small");
  const job = { spec, names: spec.names, plain: false, providerId: DEFAULT_LAYOUT_PROVIDER_ID };
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) {
      const file = next(url, context);
      if (!url.endsWith("/tools/anchor_1m_graph.mjs")) return file;
      const source = String(file.source).replace("return fingerprint(layout);",
        'if (++checked === 2) throw new Error("verification failed", { cause: new Error("ownership mismatch") }); return fingerprint(layout);');
      return { ...file, source: "let checked = 0;" + source };
    } });
    await import("./tools/anchor_1m_worker.mjs");
  `, "worker", JSON.stringify(job)], { encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  const events = child.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(events.filter(x => x.phase === "verifyProduct").map(x => x.state), ["enter"]);
  const results = events.filter(x => x.event === "result");
  assert.equal(results.length, 1);
  const [failed] = results;
  assert.equal(failed.ok, false);
  assert.equal(failed.sha, undefined);
  assert.equal(failed.details.operation, "benchmark.anchor-1m");
  assert.equal(failed.details.phase, "verify");
  assert.equal(failed.details.moduleName, spec.top);
  assert.match(failed.details.error.stack, /verifyProduct/);
  assert.equal(failed.details.error.cause.message, "ownership mismatch");
});

test("1M supervised product replay excludes warmup and agrees with plain geometry and diagnostics", async t => {
  const input = fixture(t);
  const { spec, manifest, save } = input;
  if (process.platform !== "linux") {
    assert.equal((await readSpec(manifest, "small")).names.length, 1);
    return;
  }
  const measured = await replayCase(input, "trace", false);
  assert.equal(measured.summary.passed, 1, JSON.stringify(measured.data.slice(-3)));
  assert.equal(measured.summary.failedProcesses, 0);
  assert.equal(measured.data.filter(row => row.event === "start").length, 1);
  assert.ok(measured.data.some(row => row.phase === "orientGraph" && row.state === "leave" && row.memory.heapUsed));
  assert.equal(measured.result.stats.details.p4.candidates, 4);
  assert.ok(measured.result.stats.digestBytes.createCanonicalGraph > 0);
  const plain = await replayCase(input, "plain", true);
  assert.equal(plain.summary.joinMs.count, 0);
  assert.equal(plain.result.sha, measured.result.sha);
  assert.equal(plain.data.some(row => row.event === "phase"), false);
  await assert.rejects(replayCase(input, "trace", true), { code: "EEXIST" });
  Object.assign(spec, { names: [...spec.names, "missing"], kind: "modules", caseTimeoutMs: 10000 });
  save();
  const bad = await replayCase(input, "bad", true);
  assert.equal(bad.summary.failedProcesses, 1);
  assert.equal(bad.summary.failed, 2);
  assert.match(bad.data.find(row => row.event === "process").stderr, /Module inventory mismatch/);
});
