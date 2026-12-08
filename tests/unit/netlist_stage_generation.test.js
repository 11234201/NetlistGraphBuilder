import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const generator = fileURLToPath(new URL("../../tools/synthesize_netlist_stages.py", import.meta.url));
const linuxOnly = { skip: process.platform !== "linux" && "Linux synthesis tool, verified on mfs-remote" };
const hash = source => createHash("sha256").update(source).digest("hex");

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "ngb-stage-generation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rtl = join(root, "rtl"), library = join(root, "library.lib"), yosys = join(root, "yosys"), output = join(root, "output");
  for (const name of ["a", "b"]) {
    await mkdir(join(rtl, "datapath", name), { recursive: true });
    await writeFile(join(rtl, "datapath", name, "top.v"), "module tc(input [1:0] a, output [1:0] y); assign y=a; endmodule\n");
  }
  await writeFile(library, "library(test) {}\n");
  await writeFile(yosys, `#!/usr/bin/env python3
import json, os, pathlib, subprocess, sys, time
if "-V" in sys.argv:
    print("Yosys test-only fixture 1.0")
    sys.exit(0)
script = pathlib.Path(sys.argv[sys.argv.index("-s") + 1])
stage = script.parent.name
if stage == os.environ.get("FAKE_FAIL_STAGE"):
    sys.exit(17)
if stage == os.environ.get("FAKE_TIMEOUT_STAGE"):
    marker = str(script.parent / "orphan-marker")
    subprocess.Popen([sys.executable, "-c", "import time,pathlib;time.sleep(.5);pathlib.Path(" + repr(marker) + ").write_text('orphan')"])
    time.sleep(2)
for line in script.read_text().splitlines():
    if line.startswith("write_verilog "):
        filename = json.loads(line[line.index('"'):])
        pathlib.Path(filename).write_text("module tc; endmodule\\n")
    elif line.startswith("write_json "):
        filename = json.loads(line[len("write_json "):])
        pathlib.Path(filename).write_text(json.dumps({"modules":{"tc":{"ports":{"a":{"direction":"input","bits":[2,3]}},"cells":{"u":{"type":"$add","parameters":{"A_WIDTH":"10"},"connections":{"A":[2,3],"Y":[4,5]}}}}}}))
`);
  await chmod(yosys, 0o755);
  const run = (extra = [], env = {}) => spawnSync("python3", [generator, "--yosys", yosys, "--rtl-root", rtl,
    "--library", library, "--output", output, "--expected-cases", "2", "--jobs", "2", ...extra],
  { encoding: "utf8", env: { ...process.env, ...env }, timeout: 15_000 });
  const manifest = async () => JSON.parse(await readFile(join(output, "manifest.json"), "utf8"));
  return { root, rtl, library, yosys, output, run, manifest };
}

test("stage generator exports all identities, boundaries, hashes and source statistics", linuxOnly, async t => {
  const f = await fixture(t), result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const manifest = await f.manifest();
  assert.equal(manifest.expectedDesigns, 2);
  assert.equal(manifest.expectedCases, 6);
  assert.equal(manifest.complete, true);
  assert.equal(manifest.completeFixtureSet, true);
  assert.equal(manifest.failed, 0);
  assert.deepEqual(manifest.cases.map(row => `${row.name}/${row.stage}`), ["a/proc", "a/coarse", "a/mapped", "b/proc", "b/coarse", "b/mapped"]);
  assert.equal(manifest.yosysSha256, hash(await readFile(f.yosys)));
  assert.equal(manifest.libraries[0].sha256, hash(await readFile(f.library)));
  for (const row of manifest.cases) {
    assert.equal(row.status, "passed");
    for (const key of ["source", "netlist", "design", "script"]) assert.equal(row[`${key}Sha256`], hash(await readFile(row[key])));
    assert.equal(row.maximumConnectionWidth, 2);
    assert.equal(row.parameterCount, 1);
    assert.deepEqual(row.cellTypes, { $add: 1 });
    const script = await readFile(row.script, "utf8");
    assert.match(script, /write_verilog -norename -noattr -noexpr -nodec/);
    if (row.stage === "proc") { assert.match(script, /\nproc\nopt_clean\n/); assert.doesNotMatch(script, /synth|techmap/); }
    if (row.stage === "coarse") { assert.match(script, /synth -top tc -run coarse/); assert.doesNotMatch(script, /dfflibmap|\nabc /); }
    if (row.stage === "mapped") assert.match(script, /dfflibmap -liberty/);
  }
});

test("stage generator rejects incomplete or ambiguous input and preserves existing outputs", linuxOnly, async t => {
  const f = await fixture(t);
  const invalid = f.run(["--expected-cases", "47"]);
  assert.equal(invalid.status, 1);
  const details = JSON.parse(invalid.stderr);
  assert.equal(details.operation, "netlist-stages.generate");
  assert.equal(details.code, "netlist-stages.generation-failed");
  assert.equal(details.details.error.name, "ValueError");
  assert.match(details.details.error.stack, /Expected 47 uniquely named RTL designs/);
  assert.equal(f.run().status, 0);
  const before = await readFile(join(f.output, "manifest.json"));
  const repeated = f.run();
  assert.equal(repeated.status, 1);
  assert.equal(JSON.parse(repeated.stderr).details.error.name, "FileExistsError");
  assert.deepEqual(await readFile(join(f.output, "manifest.json")), before);
});

test("stage generator validates requested identities before marking filtered runs partial", linuxOnly, async t => {
  const f = await fixture(t);
  for (const selection of [["unknown"], ["a", "a"]]) {
    const result = f.run(["--cases", ...selection]);
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stderr).details.error.message, /unique known design names/);
  }
  const result = f.run(["--cases", "b"]);
  assert.equal(result.status, 0, result.stderr);
  const manifest = await f.manifest();
  assert.equal(manifest.expectedDesigns, 1);
  assert.equal(manifest.expectedCases, 3);
  assert.equal(manifest.completeFixtureSet, false);
  assert.deepEqual(manifest.cases.map(row => row.name), ["b", "b", "b"]);
});

test("stage failures keep original error, stage scope and successful siblings in manifest", linuxOnly, async t => {
  const f = await fixture(t), result = f.run([], { FAKE_FAIL_STAGE: "coarse" });
  assert.equal(result.status, 1);
  const manifest = await f.manifest();
  assert.equal(manifest.complete, true);
  assert.equal(manifest.failed, 2);
  for (const row of manifest.cases) {
    if (row.stage !== "coarse") { assert.equal(row.status, "passed"); continue; }
    assert.equal(row.status, "failed");
    assert.equal(row.exitCode, 17);
    assert.equal(row.operation, "netlist-stages.synthesize");
    assert.equal(row.code, "netlist-stages.synthesis-failed");
    assert.equal(row.details.error.name, "RuntimeError");
    assert.match(row.details.error.stack, /Yosys exited with code 17/);
    assert.equal(row.netlistSha256, null);
    assert.equal(row.designSha256, null);
  }
});

test("synthesis timeout kills process descendants and remains a stage failure", linuxOnly, async t => {
  const f = await fixture(t), result = f.run(["--timeout", "0.2"], { FAKE_TIMEOUT_STAGE: "proc" });
  assert.equal(result.status, 1);
  const manifest = await f.manifest();
  assert.equal(manifest.failed, 2);
  for (const row of manifest.cases.filter(row => row.stage === "proc")) {
    assert.equal(row.status, "timeout");
    assert.equal(row.code, "netlist-stages.timeout");
    assert.equal(row.details.error.name, "TimeoutExpired");
    assert.match(row.details.error.stack, /TimeoutExpired/);
    await new Promise(resolve => setTimeout(resolve, 550));
    await assert.rejects(readFile(join(f.output, row.name, row.stage, "orphan-marker")), { code: "ENOENT" });
  }
});
