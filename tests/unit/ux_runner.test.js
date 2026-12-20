import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runUxTests, uxSuites } from "../../tools/run_ux_tests.mjs";

const session = new URL("../e2e/browser_test_session.mjs", import.meta.url);
const read = file => readFileSync(file, "utf8");

function fixture(mode) {
  return `
    import { spawn } from "node:child_process";
    import { runBrowserTest } from ${JSON.stringify(session.href)};
    const mode = ${JSON.stringify(mode)};
    await runBrowserTest(async () => {
      if (mode === "timeout") await new Promise(() => {});
      if (mode === "playwright") throw Object.assign(new Error("Locator timed out"), { name: "TimeoutError" });
      if (mode === "falsy") throw null;
      if (mode === "failure") throw new Error("Failed assertion", { cause: new Error("Stale row") });
    }, {
      createServer() {
        const source = 'console.log(JSON.stringify({event:"ready",url:"http://localhost"}));setInterval(()=>{},1000)';
        const server = spawn(process.execPath, ["-e", source], { windowsHide: true });
        console.log("owned_server=" + server.pid);
        return server;
      },
      chromium: {
        async launch() {
          if (mode === "missing") throw new Error("Missing browser");
          return { async close() {
            console.log("browser-closed");
            if (mode === "cleanup" || mode === "playwright") throw new Error("Browser cleanup failed");
          } };
        }
      }
    });`;
}

test("the UX command has distinct, existing groups and rejects invalid selections or deadlines", async () => {
  assert.equal(uxSuites.length, 22);
  assert.equal(new Set(uxSuites).size, uxSuites.length);
  for (const name of uxSuites) assert.ok(existsSync(new URL(`../e2e/${name}_e2e.mjs`, import.meta.url)), name);
  for (const suites of [[], ["../outside"], [uxSuites[0], uxSuites[0]]]) {
    await assert.rejects(runUxTests({ suites }), /unique suite names/);
  }
  for (const budget of [0, NaN, 0.5, 2147483647]) await assert.rejects(runUxTests({ budget }), /timer range/);
});

test("UX failures, missing browsers, timeouts and absent runs retain independent evidence and still clean up", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "ngb-ux-runner-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const folder = join(cwd, "tests", "e2e");
  mkdirSync(folder, { recursive: true });
  const modes = ["failure", "missing", "timeout", "cleanup", "empty", "playwright", "falsy", "success"];
  const suites = uxSuites.slice(0, modes.length);
  for (const [i, mode] of modes.entries()) {
    writeFileSync(join(folder, suites[i] + "_e2e.mjs"), mode === "empty" ? "" : fixture(mode));
  }
  const report = await runUxTests({ cwd, suites, budget: 50, print() {} });
  assert.deepEqual(JSON.parse(read(join(report.directory, "report.json"))), report);
  assert.deepEqual([report.total, report.passed, report.failed, report.timedOut], [8, 1, 7, 2]);
  assert.deepEqual(report.results.map(result => result.stage),
    ["scenario", "browser", "scenario", "cleanup", "startup", "scenario", "scenario", "complete"]);
  const failures = read(join(report.directory, "failures.jsonl")).trim().split("\n").map(line => JSON.parse(line).details);
  assert.equal(failures.length, 7);
  assert.equal(failures[0].operation, "test.ux");
  assert.equal(failures[0].error.cause.message, "Stale row");
  assert.match(failures[0].error.stack, /workbench_activity_e2e/);
  assert.equal(failures[1].error.message, "Missing browser");
  assert.equal(failures[2].code, "ux.timeout");
  assert.equal(failures[5].code, "ux.timeout");
  assert.equal(failures[5].error.errors[0].name, "TimeoutError");
  assert.match(failures[6].error.message, /without an error/);
  for (const [i, result] of report.results.entries()) {
    assert.equal(result.suite, suites[i]);
    assert.ok(result.durationMs >= 0);
    const raw = read(result.file);
    if (modes[i] === "empty") continue;
    const pid = Number(raw.match(/owned_server=(\d+)/)?.[1]);
    assert.ok(pid > 0, raw);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(raw.includes("browser-closed"), modes[i] !== "missing");
  }
});
