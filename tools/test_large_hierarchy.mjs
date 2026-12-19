import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, open, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeLogDetails } from "../src/foundation/log_details.js";
import { collectDiagnostics } from "./release_diagnostics.mjs";
import { checkHierarchyAudit, hierarchySummary } from "./large_hierarchy_acceptance.mjs";
import { checkOpenSta } from "./large_opensta_acceptance.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const suites = { hierarchy: "large_hierarchy_e2e", "instance-timing-compare": "large_yosys_compare_e2e",
  opensta: "large_opensta_e2e" };

async function check(directory, row) {
  const name = row.name;
  const path = join(directory, row.id);
  await mkdir(path);
  row.log = row.id + ".log";
  const log = await open(join(directory, row.log), "wx", 0o600);
  let result;
  try {
    result = spawnSync(process.execPath, ["tests/e2e/" + suites[name] + ".mjs"], {
      cwd: root, stdio: ["ignore", log.fd, log.fd],
      env: { ...process.env, NGB_RELEASE_AUDIT: path + ".diagnostics.jsonl", NGB_LARGE_EVIDENCE: path }
    });
  } finally { await log.close(); }
  if (result.error) throw result.error;
  row.exitCode = result.status;
  row.diagnostics = await collectDiagnostics(name, path);
  const outputs = await readdir(path);
  assert.equal(outputs.length, 1, "Missing or duplicate scenario output");
  row.report = join(row.id, outputs[0], "report.json");
  const report = JSON.parse(await readFile(join(directory, row.report), "utf8"));
  assert.equal(report.name, name);
  if (report.failure) row.scenarioFailure = report.failure;
  assert.equal(report.status, "PASSED", report.failure?.code);
  assert.equal(result.status, 0, "Scenario process failed");
  checkHierarchyAudit(name, row.diagnostics);
  if (name === "opensta") {
    assert.equal(report.baseline, false);
    assert.ok(report.peakHeapMiB > 0 && report.peakHeapMiB < 300);
    assert.ok(report.controls.some(event => event.event === "job.completed"));
    assert.ok(report.controls.every(event => event.event !== "job.failed"));
    row.metrics = checkOpenSta(report);
    row.sta = report.sta;
  } else row.metrics = hierarchySummary(report);
  row.status = "PASSED";
}

async function main() {
  const base = join(root, "dc_runs", "large_shell");
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, "hierarchy-suite-"));
  const file = join(dir, "acceptance.json");
  const report = { status: "RUNNING", rounds: 3, started: new Date().toISOString(), checks: [] };
  console.log("Hierarchy acceptance " + file);
  for (let round = 1; round <= report.rounds; round++) {
    for (const name of process.argv.includes("--opensta") ? ["opensta"] : Object.keys(suites)) {
      const row = { id: name + "-" + round, name, round, status: "FAILED" };
      report.checks.push(row);
      try { await check(dir, row); }
      catch (error) {
        row.failure = sanitizeLogDetails({ operation: "large-shell.acceptance", code: error.code || "large-shell.failed",
          scenario: name, round, error });
        process.exitCode = 1;
      }
      console.log(row.status + " " + row.id + (row.failure ? " (" + (row.scenarioFailure?.code || row.failure.code) +
        ", see " + (row.report || row.log) + ")" : ""));
      await writeFile(file, JSON.stringify(report, null, 2));
    }
  }
  report.finished = new Date().toISOString();
  report.status = report.checks.every(r => r.status === "PASSED") ? "PASSED" : "FAILED";
  await writeFile(file, JSON.stringify(report, null, 2));
  console.log(report.status + " " + file);
}

main().catch(error => {
  console.error(JSON.stringify(sanitizeLogDetails({ operation: "large-shell.acceptance",
    code: error.code || "large-shell.runner-failed", error })));
  process.exitCode = 1;
});
