import assert from "node:assert/strict";
import test from "node:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const repository = new URL("../../", import.meta.url);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "ngb-unit-discovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (name, text) => {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  write("package.json", '{"type":"module"}');
  for (const file of ["tools/run-unit-tests.mjs", "tools/unit_test_discovery.mjs", "tools/test-reporters/release.mjs",
    "tools/test-reporters/brief.mjs", "src/app/processLog.js", "src/foundation/log_details.js"]) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(new URL(file, repository), target);
  }
  const counts = join(root, "counts.json");
  function run(release = true) {
    const env = { ...process.env, NGB_RELEASE_COUNTS: counts };
    delete env.NODE_TEST_CONTEXT;
    const args = release ? ["--test-reporter=./tools/test-reporters/release.mjs"] : [];
    const result = spawnSync(process.execPath, [...args, "tools/run-unit-tests.mjs"], {
      env, cwd: root, timeout: 15000, encoding: "utf8"
    });
    assert.ifError(result.error);
    return { output: result.stdout + result.stderr, status: result.status };
  }
  return { root, write, run, counts };
}

const passing = 'import test from "node:test"; test("same name", () => {});';
function diagnostic(result, code) {
  assert.notEqual(result.status, 0, result.output);
  const line = result.output.split(/\r?\n/).find(text => text.startsWith("{") && text.includes(code));
  assert.ok(line, result.output);
  const { level, details } = JSON.parse(line);
  assert.equal(level, "error");
  assert.equal(details.code, code);
  assert.ok(details.operation && details.error.stack);
  return details;
}

test("unit runner imports every nested file once in repository path order and release counts both basenames", t => {
  const { root, write, run, counts } = fixture(t);
  const paths = ["a #/duplicate.test.js", "b/duplicate.test.js", "duplicate.test.js", "http_transport.test.js"];
  for (const name of paths.toReversed()) {
    write("tests/unit/" + name, `${passing}
      import { appendFileSync } from "node:fs";
      appendFileSync("order.txt", ${JSON.stringify(name + "\n")});`);
  }
  write("tests/unit/ignored.js", "throw new Error('not a test')");
  write("tests/fixtures/ignored.test.js", "throw new Error('outside')");
  const result = run();
  assert.equal(result.status, 0, result.output);
  assert.equal(readFileSync(join(root, "order.txt"), "utf8"), paths.join("\n") + "\n");
  assert.deepEqual(JSON.parse(readFileSync(counts, "utf8")), { passed: 4, skipped: [], testFiles: 4 });
});

test("release refuses missing native results despite a passing namesake and unrelated helper results", t => {
  const { write, run, counts } = fixture(t);
  write("tests/unit/same.test.js", passing);
  write("tests/fixtures/same.test.js", passing);
  write("tests/unit/nested/same.test.js", "import '../../fixtures/same.test.js';");
  const failure = diagnostic(run(), "test.missing-results");
  assert.deepEqual(failure.missing, ["tests/unit/nested/same.test.js"]);
  assert.equal(existsSync(counts), false);
});

test("release cannot publish a passing receipt if a module fails after registering its tests", t => {
  const { write, run, counts } = fixture(t);
  write("tests/unit/late.test.js", passing + "\nawait import('./absent.js');");
  const result = run();
  const failure = diagnostic(result, "ERR_MODULE_NOT_FOUND");
  assert.equal(failure.operation, "test.import");
  assert.equal(failure.fileName, "tests/unit/late.test.js");
  assert.equal(existsSync(counts), false);
  assert.equal(result.output.split(/\r?\n/).filter(line => line.startsWith("{")).length, 1);
});

test("empty test files fail discovery before importing any tests", t => {
  const { root, write, run } = fixture(t);
  write("tests/unit/first.test.js", "import { writeFileSync } from 'node:fs'; writeFileSync('ran', 'yes');");
  write("tests/unit/z/empty.test.js", "");
  const failure = diagnostic(run(false), "test.empty-file");
  assert.equal(failure.fileName, "tests/unit/z/empty.test.js");
  assert.equal(existsSync(join(root, "ran")), false);
});

test("an empty unit tree and an import failure cannot be reported as successful runs", t => {
  const { write, run } = fixture(t);
  write("tests/unit/notes.txt", "not a test");
  diagnostic(run(false), "test.empty-suite");
  write("tests/unit/import.test.js", "import './missing.js';");
  const failure = diagnostic(run(false), "ERR_MODULE_NOT_FOUND");
  assert.equal(failure.operation, "test.import");
  assert.equal(failure.fileName, "tests/unit/import.test.js");
});

test("unit discovery refuses nested links before reading or importing outside tests", t => {
  const { root, write, run } = fixture(t);
  write("tests/unit/first.test.js", passing);
  write("outside/hidden.test.js", "import { writeFileSync } from 'node:fs'; writeFileSync('ran', 'yes');");
  const directory = join(root, "tests/unit/nested");
  mkdirSync(directory);
  symlinkSync(join(root, "outside"), join(directory, "link"), process.platform === "win32" ? "junction" : "dir");
  const failure = diagnostic(run(false), "test.path-escape");
  assert.equal(failure.fileName, "tests/unit/nested/link");
  assert.equal(existsSync(join(root, "ran")), false);
});
