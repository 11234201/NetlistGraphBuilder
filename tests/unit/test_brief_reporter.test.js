import { AssertionError, deepEqual, equal, match, doesNotMatch, ifError } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import brief from "../../tools/test-reporters/brief.mjs";

const repository = new URL("../../", import.meta.url);
const reporterUrl = new URL("tools/test-reporters/brief.mjs", repository);
const reporterPath = fileURLToPath(reporterUrl);
const relativeTestFile = "tests/unit/test_brief_reporter.test.js";

function runNode(args, reporter, { slowest } = {}) {
  const env = { ...process.env, NO_COLOR: "1" };
  delete env.NODE_TEST_CONTEXT;
  delete env.FORCE_COLOR;
  delete env.BRIEF_SLOWEST;
  if (slowest) env.BRIEF_SLOWEST = slowest;
  const result = spawnSync(process.execPath, [
    ...(reporter ? [`--test-reporter=${reporter}`] : []),
    ...args
  ], { cwd: repository, env, encoding: "utf8", timeout: 15000 });
  ifError(result.error);
  return result;
}

test("brief reporter shows one bounded failure and uses the root summary", async () => {
  const error = new AssertionError({
    actual: { password: "hidden-value", bytes: "a".repeat(3500) },
    expected: { bytes: "ok" },
    operator: "deepStrictEqual"
  });
  const outside = pathToFileURL(fileURLToPath(new URL("../elsewhere.js", repository)));
  error.stack = `AssertionError: mismatch\n    at helper (${outside}:2:3)\n    at test (${import.meta.url}:7:8)`;
  const leaf = { name: "check value", nesting: 1, file: import.meta.url, line: 2, column: 3 };
  const wrapper = { failureType: "testCodeFailure", cause: error };
  const counts = { tests: 5, passed: 1, failed: 1, skipped: 1, todo: 1, cancelled: 1 };
  const events = [
    { type: "test:start", data: { name: "suite", nesting: 0 } },
    { type: "test:fail", data: { ...leaf, details: { error: wrapper } } },
    { type: "test:fail", data: { name: "suite", nesting: 0, details: { error: { failureType: "subtestsFailed" } } } },
    { type: "test:fail", data: { ...leaf, name: "pending fix", todo: true, details: { error: wrapper } } },
    { type: "test:diagnostic", data: { nesting: 0, message: "tests 5" } },
    { type: "test:diagnostic", data: { ...leaf, message: "additional context" } },
    { type: "test:summary", data: { file: import.meta.url, counts: { ...counts, tests: 99 }, duration_ms: 5 } },
    { type: "test:summary", data: { counts, duration_ms: 8 } }
  ];
  let output = "";
  for await (const chunk of brief(events)) output += chunk;

  equal(output.match(/^FAIL /gm)?.length, 1);
  match(output, /^FAIL tests\/unit\/test_brief_reporter\.test\.js:2:3 suite > check value$/m);
  match(output, /AssertionError \[ERR_ASSERTION\]/);
  match(output, /^  actual: .+ \[Truncated\]$/m);
  match(output, /^  expected: {"bytes":"ok"}$/m);
  match(output, /^  at tests\/unit\/test_brief_reporter\.test\.js:7:8$/m);
  match(output, /^# additional context$/m);
  doesNotMatch(output, /hidden-value|elsewhere\.js|pending fix|tests 99/);
  match(output, /tests 5 \| pass 1 \| fail 1 \| skipped 1 \| todo 1 \| cancelled 1 \| duration_ms 8\.000\n$/);
  equal(wrapper.cause, error);
  equal(error.actual.bytes.length, 3500);
});

test("real Node CLI preserves spec counts, hook failures and a failing exit code", () => {
  const fixture = `
    import assert from "node:assert/strict";
    import { before, describe, it, test } from "node:test";
    describe("outer", () => {
      describe("inner", () => {
        it("arithmetic regression", () => assert.equal(1, 2, "wrong result"));
        it.skip("intentionally skipped");
        it.todo("planned coverage");
      });
      describe("setup", () => {
        before(() => { throw new RangeError("broken hook"); });
        it("blocked by hook", () => {});
      });
    });
    test("passing", () => {});
  `;
  const args = ["--input-type=module", "--eval", fixture];
  const spec = runNode(args, "spec");
  const concise = runNode(args, reporterPath);
  equal(concise.status, spec.status);
  equal(concise.status, 1);
  const specCounts = ["tests", "pass", "fail", "skipped", "todo", "cancelled"].map((label) => {
    return spec.stdout.match(new RegExp(`^ℹ ${label} (\\d+)$`, "m"))?.[1];
  });
  const result = concise.stdout.match(/^tests (\d+) \| pass (\d+) \| fail (\d+) \| skipped (\d+) \| todo (\d+) \| cancelled (\d+) \| duration_ms [\d.]+$/m);
  deepEqual(result?.slice(1), specCounts);
  match(concise.stdout, /^FAIL .+ outer > inner > arithmetic regression$/m);
  match(concise.stdout, /^  RangeError: broken hook$/m);
  equal(concise.stdout.match(/wrong result/g)?.length, 1);
  doesNotMatch(concise.stdout, /subtests? failed|Slowest files|test\.reporter-failed/);
});

test("brief reporter uses the aggregate summary of a directly executed entry module", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ngb-brief-reporter-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const entry = join(directory, "entry.mjs");
  writeFileSync(entry, 'await import("./fixture.mjs");\n');
  writeFileSync(join(directory, "fixture.mjs"), `
    import test from "node:test";
    test("successful", (context) => context.diagnostic("tests 1337"));
  `);
  const result = runNode([entry], reporterPath, { slowest: "5" });
  equal(result.status, 0);
  match(result.stdout, /^Slowest files \(sum of top-level test durations\):$/m);
  match(result.stdout, /^  [\d.]+ ms .+$/m);
  match(result.stdout, /^tests 1 \| pass 1 \| fail 0 /m);
  match(result.stdout, /^# tests 1337$/m);
  doesNotMatch(result.stdout, /^FAIL |^# tests 1$/m);
});

test("formatting faults preserve test failures and emit one structured diagnostic", () => {
  const fixture = `
    import brief from ${JSON.stringify(reporterUrl.href)};
    const error = new Error("injected format failure", { cause: new TypeError("original cause") });
    const fail = (name) => ({
      type: "test:fail",
      data: {
        name, file: ${JSON.stringify(fileURLToPath(import.meta.url))}, line: 11, column: 3,
        get nesting() { throw error; },
        details: { error: { cause: new RangeError("actual test error") } }
      }
    });
    const summary = {
      type: "test:summary",
      data: { counts: { tests: 3, passed: 0, failed: 3, skipped: 0, todo: 0, cancelled: 0 }, duration_ms: 10 }
    };
    const next = { type: "test:fail", data: {
      name: "later failure", nesting: 0, file: ${JSON.stringify(fileURLToPath(import.meta.url))},
      details: { error: { cause: new Error("unaffected failure") } }
    } };
    for await (const part of brief([fail("first"), fail("second"), next, summary])) process.stdout.write(part);
  `;
  const result = runNode(["--input-type=module", "--eval", fixture]);
  equal(result.status, 1);
  for (const name of ["first", "second"]) {
    match(result.stdout, new RegExp(`^FAIL ${relativeTestFile.replaceAll(".", "\\.")} ${name}: actual test error$`, "m"));
  }
  match(result.stdout, /^  Error: unaffected failure$/m);
  const entries = result.stdout.split("\n").filter((line) => line.startsWith("{")).map(JSON.parse);
  equal(entries.length, 1);
  const [{ level, phase, details }] = entries;
  equal(level, "error");
  equal(phase, "runtime");
  equal(details.operation, "test.report");
  equal(details.code, "test.reporter-failed");
  equal(details.eventType, "test:fail");
  equal(details.fileName, fileURLToPath(import.meta.url));
  equal(details.line, 11);
  equal(details.column, 3);
  match(details.error.stack, /Error: injected format failure/);
  equal(details.error.cause.message, "original cause");
  match(result.stdout, /^tests 3 \| pass 0 \| fail 3 /m);
});
