import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyLargeCorpus, validateLargeManifest } from "../../tools/large_corpus_policy.mjs";

test("external corpus requires two distinct pinned Verilog inputs and explicit hierarchy", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ngb-large-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "manifest.json");
  await assert.rejects(verifyLargeCorpus(file), e => e.code === "corpus.missing-manifest" && e.cause.code === "ENOENT");
  const cases = ["bp_quad", "netcard"].map(name => ({
    name, path: name + ".v", kind: "verilog", hierarchical: name === "bp_quad", topModule: name,
    expectedMinCells: 900000, sha256: createHash("sha256").update(name).digest("hex")
  }));
  for (const change of [{name:"netcard"}, {hierarchical:false}, {path:"design.aig"}, {expectedMinCells:42},
    {sha256:"bogus"}, {kind:"rtl"}, {topModule:""}]) {
    assert.throws(() => validateLargeManifest({ version:1, cases:[{...cases[0], ...change}, cases[1]] }),
      {code:"corpus.invalid-manifest"});
  }
  await writeFile(file, JSON.stringify({ version:1, cases }));
  await assert.rejects(verifyLargeCorpus(file), {code:"ENOENT"});
  for (const item of cases) await writeFile(join(dir, item.path), item.name);
  const verified = await verifyLargeCorpus(file);
  assert.deepEqual(verified.map(item => item.bytes), [7,7]);
  await writeFile(verified[0].path, "changed");
  await assert.rejects(verifyLargeCorpus(file), {code:"corpus.hash-mismatch"});
});
