import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aigBrowserFiles, aigBrowserGroups, selectAigBrowserSuites } from "../../tools/aig_browser_suites.mjs";
import { runUxTests } from "../../tools/run_ux_tests.mjs";

test("AIG browser groups list both naming conventions exactly once and exclude large performance runs", () => {
  const all = selectAigBrowserSuites([]);
  assert.equal(all.length, Object.values(aigBrowserGroups).flat().length);
  assert.ok(all.length >= 17);
  for (const id of all) assert.ok(existsSync(new URL("../e2e/" + aigBrowserFiles.get(id), import.meta.url)), id);
  assert.ok(!all.includes("aig_performance"));
  assert.throws(() => selectAigBrowserSuites(["constructor"]), /Choose AIG groups/);
  assert.throws(() => selectAigBrowserSuites(["../unknown"]), /Choose AIG groups/);
});

test("one failing AIG scenario keeps original diagnostic evidence and cannot hide the next success", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "aig-ux-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const directory = join(cwd, "tests", "e2e");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "aig-quick-input-e2e.mjs"),
    "process.send({stage:'scenario',error:{message:'unexpected newline',stack:'case.js:34'}}); process.exitCode=1;");
  writeFileSync(join(directory, "aig_level_e2e.mjs"), "process.send({stage:'complete'});");
  const report = await runUxTests({ cwd, suites: ["aig_quick_input", "aig_level"], print() {} });
  assert.deepEqual(report.results.map(row => row.status), ["failed", "passed"]);
  assert.equal(report.failed, 1);
  const details = JSON.parse(readFileSync(join(report.directory, "failures.jsonl"), "utf8")).details;
  assert.equal(details.error.message, "unexpected newline");
  assert.equal(details.error.stack, "case.js:34");
});
