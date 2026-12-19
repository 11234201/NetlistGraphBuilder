import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { queryContext, runContextQuery } from "../../tools/context_query.mjs";
import { LOG_DETAIL_LIMITS } from "../../src/foundation/log_details.js";

function assertLoggedStack(logged, original) {
  // Deep working directories can push even a normal parser stack over
  // the single-string budget. Only the serialized diagnostic is bounded.
  const { text } = LOG_DETAIL_LIMITS;
  assert.ok(typeof original === "string" && original.length > 0);
  assert.equal(logged, original.length > text ? original.slice(0, text) + "[Truncated]" : original);
}

function routeDocument(rows = [], headings = ["sample"]) {
  return ["# Debug routes", ...headings.map(name => `### ${name}`),
    "<!-- context-routes:start -->", "| route | file | symbol | tests |", "| --- | --- | --- | --- |",
    ...rows, "<!-- context-routes:end -->", ""].join("\n");
}

function mappedRow({ route = "sample", file = "src/app/entry.js", symbol = "Run", testFile = "tests/unit/manual.test.js" } = {}) {
  return `| ${route} | \`${file}\` | \`${symbol}\` | \`${testFile}\` |`;
}

function fixture(t, files = {}) {
  const temporary = mkdtempSync(join(tmpdir(), "ngb-context-test-"));
  const root = join(temporary, "repo");
  t.after(() => {
    assert.ok(resolve(temporary).startsWith(resolve(tmpdir()) + sep));
    rmSync(temporary, { recursive: true, force: true });
  });
  function write(name, text) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }
  for (const [name, text] of Object.entries({
    "package.json": '{"type":"module"}',
    "src/app/entry.js": "export function Run() {}",
    "tests/unit/manual.test.js": "// Deliberately no direct source import; mapping is manual evidence.\n",
    "docs/DEBUGGING.md": routeDocument([mappedRow()]),
    ...files
  })) write(name, text);
  return { root, temporary, write };
}

function failure(root, args, code, options = {}) {
  const result = runContextQuery(args, { root, ...options });
  assert.equal(result.exitCode, 1);
  assert.equal(result.output.status, "error");
  assert.equal(result.output.diagnostic.level, "error");
  assert.equal(result.output.diagnostic.details.operation, "context.query");
  if (code) assert.equal(result.output.diagnostic.details.code, code);
  return result.output.diagnostic;
}

function link(t, target, path, type = "file") {
  mkdirSync(dirname(path), { recursive: true });
  try { symlinkSync(target, path, type); }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes(error.code)) {
      t.skip("Creating symbolic links requires a Windows capability unavailable to this process");
      return false;
    }
    throw error;
  }
  return true;
}

test("context query follows real module dependency forms without executing source or false references", t => {
  const { root } = fixture(t, {
    "src/app/entry.js": `
      // import './missing-comment.js';
      const note = "import './missing-string.js'";
      const regex = /import\('missing-regex'\)/;
      import { value } from './dependency.js';
      export { value } from './dependency.js';
      export * from './dependency.js';
      const lazy = import('./dependency.js');
      new Worker(new URL('./worker.js', import.meta.url), {type:'module'});
      export function Run() { return value; }
      throw new Error('The queried module must never execute');
    `,
    "src/app/dependency.js": "export const value = 1;",
    "src/app/worker.js": "throw new Error('The worker must never execute');",
    "src/app/caller.js": "import { Run } from './entry.js';",
    "tests/unit/direct.test.js": "import '../../src/app/entry.js'; throw new Error('Test source must never execute');"
  });
  const result = queryContext({ file: "src/app/entry.js" }, { root });
  assert.equal(result.status, "ok");
  assert.equal(result.dependencies.total, 5);
  assert.deepEqual(new Set(result.dependencies.items.map(item => item.kind)),
    new Set(["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration", "dynamic import", "worker entry"]));
  assert.ok(result.dependencies.items.every(item => item.evidence === "ast-module-dependency" && item.line > 0));
  assert.deepEqual(result.importers.items.map(item => item.file), ["src/app/caller.js"]);
  assert.ok(result.tests.items.some(item => item.file === "tests/unit/direct.test.js" && item.evidence === "ast-direct-test-import"));
  assert.ok(result.tests.items.some(item => item.file === "tests/unit/manual.test.js" && item.evidence === "manual-map"));
  assert.equal(result.mappings.items[0].document, "docs/DEBUGGING.md#sample");
});

test("context query reports symbol ambiguity and bounded stable groups without hiding totals", t => {
  const { root } = fixture(t, {
    "src/app/second.js": "export function Run() {}",
    "src/app/z.js": "import './entry.js';",
    "src/app/a.js": "import './entry.js';",
    "src/app/m.js": "import './entry.js';"
  });
  const all = queryContext({ symbol: "Run", limit: 100 }, { root });
  const limited = queryContext({ symbol: "Run", limit: 1 }, { root });
  assert.equal(all.ambiguous, true);
  assert.equal(all.incomplete, true);
  assert.equal(all.status, "partial");
  assert.equal(limited.targets.total, 2);
  assert.equal(limited.targets.truncated, true);
  assert.equal(limited.importers.total, 3);
  assert.equal(limited.importers.items.length, 1);
  for (const key of ["targets", "dependencies", "importers", "tests", "mappings", "ports", "symbols"]) {
    assert.deepEqual(limited[key].items, all[key].items.slice(0, 1));
    assert.equal(limited[key].total, all[key].total);
  }
  assert.deepEqual(queryContext({ symbol: "Run", limit: 1 }, { root }), limited);
});

test("context query preserves ordinary empty results and names dynamic dependency uncertainty", t => {
  const { root } = fixture(t, {
    "docs/DEBUGGING.md": routeDocument(),
    "src/app/entry.js": "export function Run(services) { return services.navigate(); }"
  });
  const result = queryContext({ file: "src/app/entry.js" }, { root });
  assert.equal(result.status, "ok");
  assert.equal(result.importers.total, 0);
  assert.equal(result.tests.total, 0);
  assert.equal(result.importers.truncated, false);
  assert.ok(result.limitations.some(value => /dynamic.*unknown/i.test(value)));
  assert.ok(result.limitations.some(value => /not a complete function call graph/i.test(value)));
});

test("context query makes clipping of long capabilities and declaration names visible", t => {
  const longName = "z".repeat(900);
  const { root } = fixture(t, {
    "src/app/entry.js": `export function Run() {}
      export const ${longName} = 1;
      export const samplePorts = Object.freeze({ services: [${JSON.stringify(longName)}] });`
  });
  const result = queryContext({ file: "src/app/entry.js" }, { root });
  assert.equal(result.status, "partial");
  assert.equal(result.incomplete, true);
  assert.equal(result.ports.truncated, true);
  assert.equal(result.symbols.truncated, true);
  assert.ok(result.ports.items.some(item => /Truncated/.test(item.name)));
  assert.ok(!JSON.stringify(result).includes(longName));
});

test("context query bounds a large manual test collection without hiding its size in a nested field", t => {
  const names = Array.from({ length: 25 }, (_, i) => `tests/unit/check_${String(i).padStart(2, "0")}.test.js`);
  const files = Object.fromEntries(names.map(name => [name, "// manually reviewed only"]));
  const row = `| sample | \`src/app/entry.js\` | \`Run\` | ${names.map(name => `\`${name}\``).join(", ")} |`;
  const { root } = fixture(t, { ...files, "docs/DEBUGGING.md": routeDocument([row]) });
  const result = queryContext({ file: "src/app/entry.js", limit: 2 }, { root });
  assert.equal(result.tests.total, 25);
  assert.equal(result.tests.items.length, 2);
  assert.equal(result.tests.truncated, true);
  assert.equal(result.status, "partial");
  assert.ok(result.mappings.items.every(item => !Array.isArray(item.tests) || item.tests.length <= 2));
});

test("context query reports frozen controller capabilities as declarations, with dynamic members unknown", t => {
  const { root } = fixture(t, {
    "src/app/entry.js": `export function Run() {}
      const selected = 'choose';
      export const samplePorts = Object.freeze({ state: ['document'], services: ['navigate', selected], elements: [] });`
  });
  const result = queryContext({ file: "src/app/entry.js" }, { root });
  assert.ok(result.ports.items.some(item => item.capability === "state" && item.name === "document"));
  assert.ok(result.ports.items.some(item => item.capability === "services" && item.name === "navigate"));
  assert.ok(result.ports.items.some(item => item.capability === "services" && item.name === "<unknown>"));
  assert.ok(result.ports.items.every(item => item.evidence === "declared-port"));
});

test("context query exposes unresolved capability declarations instead of reporting no ports", t => {
  const { root, write } = fixture(t);
  for (const declaration of ["factory()", "{ services: capabilities }", "Object.freeze({ ...capabilities })"]) {
    write("src/app/entry.js", `export function Run() {}
      function factory() { throw new Error('must not execute'); }
      const capabilities = [];
      export const samplePorts = ${declaration};`);
    const result = queryContext({ file: "src/app/entry.js" }, { root });
    assert.equal(result.status, "partial");
    assert.equal(result.incomplete, true);
    assert.ok(result.ports.items.some(item => item.name === "<unknown>" || item.capability === "<unknown>"));
  }
});

test("context query limits scans to source, direct unit tests and the specified documentation", t => {
  const { root } = fixture(t, {
    "dc_runs/unreadable.js": "not valid javascript !!!",
    "dist/entry.js": "not valid javascript !!!",
    "vendor/unrelated.js": "not valid javascript !!!",
    "docs/other.md": "ignored",
    "tests/unit/nested/hidden.js": "not valid javascript !!!",
    "tests/unit/nested/manual.test.js": "import '../../../src/app/entry.js';"
  });
  const read = [];
  const result = queryContext({ file: "src/app/entry.js" }, { root, readText(path, encoding) {
    // The checkout or TMPDIR may itself live under dc_runs or dist.
    read.push(relative(root, path));
    return readFileSync(path, encoding);
  } });
  for (const path of read) {
    assert.ok(!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep), path);
    assert.doesNotMatch(path, /(?:dc_runs|dist|unrelated|other\.md|hidden\.js)/);
  }
  assert.ok(result.tests.items.some(item => item.file === "tests/unit/manual.test.js" && item.evidence === "manual-map"));
  assert.ok(result.tests.items.some(item => item.file === "tests/unit/nested/manual.test.js" && item.evidence === "ast-direct-test-import"));
});

test("context query permits only the shared resolver's exact Graphviz vendor edge", t => {
  const { root } = fixture(t, {
    "src/platform/graphviz_vendor.js": "export { instance } from '../../vendor/graphviz/viz.js';",
    "vendor/graphviz/viz.js": "export const instance = () => {};"
  });
  // The shared resolver's exception is an ImportDeclaration, not an arbitrary reexport.
  failure(root, ["--file", "src/platform/graphviz_vendor.js"], "context.module-graph");
  writeFileSync(join(root, "src/platform/graphviz_vendor.js"), "import { instance } from '../../vendor/graphviz/viz.js'; export { instance };");
  const result = queryContext({ file: "src/platform/graphviz_vendor.js" }, { root });
  assert.ok(result.dependencies.items.some(item => item.target === "vendor/graphviz/viz.js"));
});

test("context query preserves vendor syntax errors and their original source location", t => {
  const { root } = fixture(t, {
    "src/platform/graphviz_vendor.js": "import { instance } from '../../vendor/graphviz/viz.js'; export { instance };",
    "vendor/graphviz/viz.js": "export const instance = ;"
  });
  const events = [];
  const diagnostic = failure(root, ["--file", "src/platform/graphviz_vendor.js"], "context.syntax-error", {
    logProcess: (...event) => events.push(event)
  });
  assert.equal(events.length, 1);
  const original = events[0][3].error;
  assert.ok(original instanceof SyntaxError);
  assert.equal(diagnostic.details.fileName, "vendor/graphviz/viz.js");
  assert.equal(diagnostic.details.line, original.loc.line);
  assert.equal(diagnostic.details.column, original.loc.column);
  assertLoggedStack(diagnostic.details.error.stack, original.stack);
});

test("context query normalizes rooted test imports before matching source identities", t => {
  const { root } = fixture(t, {
    "tests/unit/rooted.test.js": "import '/src/app/./entry.js'; import('/src/app/nested/../entry.js');"
  });
  const result = queryContext({ file: "src/app/entry.js" }, { root });
  const references = result.tests.items.filter(item => item.file === "tests/unit/rooted.test.js");
  assert.ok(references.length > 0);
  assert.ok(references.every(item => item.target === "src/app/entry.js" && item.evidence === "ast-direct-test-import"));
});

test("context query rejects unsafe or malformed arguments with structured failures", t => {
  const { root } = fixture(t);
  for (const args of [[], ["--file"], ["--other", "x"], ["--file", "src/app/entry.js", "--file", "src/app/entry.js"],
    ["--file", "src/app/entry.js", "--symbol", "Run"], ["--symbol", "Run", "--limit", "0"],
    ["--symbol", "Run", "--limit", "101"], ["--symbol", "Run", "--limit", "1.5"], ["--symbol", "Run", "--limit", "01"],
    ["--symbol", "bad-name"], ["--file", "../outside.js"], ["--file", "src/../outside.js"],
    ["--file", "src//entry.js"], ["--file", "tests/unit/manual.test.js"], ["--file", "docs/DEBUGGING.md"],
    ["--file", join(root, "src/app/entry.js")]]) {
    failure(root, args);
  }
  assert.equal(runContextQuery(["--help"], { root }).exitCode, 0);
});

test("context query distinguishes absent targets, syntax failures and unresolved runtime requests", t => {
  const { root, write } = fixture(t);
  failure(root, ["--file", "src/missing.js"], "context.read-failed");
  failure(root, ["--symbol", "Absent"], "context.target-not-found");
  write("src/app/broken.js", "export function (");
  failure(root, ["--file", "src/app/entry.js"], "context.syntax-error");
  write("src/app/broken.js", "import './missing.js';");
  failure(root, ["--file", "src/app/entry.js"], "context.module-graph");
  write("src/app/broken.js", "const path = './entry.js'; import(path);");
  failure(root, ["--file", "src/app/entry.js"], "context.module-graph");
});

test("context query fails on stale mapping files, symbols, tests, headings and malformed maps", t => {
  const { root, write } = fixture(t);
  for (const row of [mappedRow({ file: "src/app/missing.js" }), mappedRow({ symbol: "Gone" }),
    mappedRow({ testFile: "tests/unit/gone.test.js" }), mappedRow({ route: "unknown-route" }),
    mappedRow({ file: "../outside.js" }), mappedRow({ testFile: "tests/unit/../../outside.test.js" })]) {
    write("docs/DEBUGGING.md", routeDocument([row]));
    failure(root, ["--file", "src/app/entry.js"], "context.stale-map");
  }
  for (const text of ["# no map", routeDocument().replace("| route |", "| topic |"), routeDocument() + "<!-- context-routes:start -->"]) {
    write("docs/DEBUGGING.md", text);
    failure(root, ["--file", "src/app/entry.js"], "context.invalid-map");
  }
});

test("context query refuses stale and syntactically invalid direct test references", t => {
  const { root, write } = fixture(t);
  write("tests/unit/stale.test.js", "import '../../src/app/absent.js';");
  failure(root, ["--file", "src/app/entry.js"], "context.stale-test-import");
  write("tests/unit/stale.test.js", "function broken(");
  failure(root, ["--file", "src/app/entry.js"], "context.syntax-error");
});

for (const scenario of ["source-file", "source-directory", "source-root", "test-file", "test-root", "document-file", "document-root", "vendor-file"]) {
  test(`context query rejects an escaping ${scenario} symbolic link before reading it`, t => {
    const { root, temporary, write } = fixture(t);
    const outside = join(temporary, "outside");
    mkdirSync(outside);
    mkdirSync(join(outside, "app"));
    writeFileSync(join(outside, "app/entry.js"), "export function Run() {}");
    writeFileSync(join(outside, "foreign.js"), "export const foreign = 1;");
    writeFileSync(join(outside, "DEBUGGING.md"), routeDocument([mappedRow()]));
    const cases = {
      "source-file": [join(outside, "foreign.js"), join(root, "src/app/linked.js"), "file"],
      "source-directory": [outside, join(root, "src/linked"), "dir"],
      "source-root": [outside, join(root, "src"), "dir"],
      "test-file": [join(outside, "foreign.js"), join(root, "tests/unit/linked.test.js"), "file"],
      "test-root": [outside, join(root, "tests/unit"), "dir"],
      "document-file": [join(outside, "DEBUGGING.md"), join(root, "docs/DEBUGGING.md"), "file"],
      "document-root": [outside, join(root, "docs"), "dir"],
      "vendor-file": [join(outside, "foreign.js"), join(root, "vendor/graphviz/viz.js"), "file"]
    };
    if (scenario === "vendor-file") write("src/platform/graphviz_vendor.js", "import { foreign } from '../../vendor/graphviz/viz.js';");
    const [target, path, type] = cases[scenario];
    if (existsSync(path)) rmSync(path, { recursive: true, force: true });
    if (!link(t, target, path, type)) return;
    let escapedReads = 0;
    failure(root, ["--file", "src/app/entry.js"], "context.path-escape", { readText(path, encoding) {
      if (path.startsWith(outside + sep)) escapedReads++;
      return readFileSync(path, encoding);
    } });
    assert.equal(escapedReads, 0);
  });
}

test("context query rejects links between repository scopes and detects source directory cycles", t => {
  const { root } = fixture(t);
  const linked = join(root, "src/app/test.js");
  if (!link(t, join(root, "tests/unit/manual.test.js"), linked)) return;
  failure(root, ["--file", "src/app/entry.js"], "context.path-escape");
  rmSync(linked);
  if (!link(t, join(root, "src"), join(root, "src/loop"), "dir")) return;
  failure(root, ["--file", "src/app/entry.js"], "context.path-cycle");
});

test("context query preserves original I/O errors at the single diagnostic boundary even when the sink fails", t => {
  const { root } = fixture(t);
  const cause = Object.assign(new Error("disk detail"), { code: "EIO" });
  const original = Object.assign(new Error("cannot read fixture", { cause }), { code: "EACCES" });
  const seen = [];
  const readText = () => { throw original; };
  assert.throws(() => queryContext({ file: "src/app/entry.js" }, { root, readText }), error => error === original);
  const diagnostic = failure(root, ["--file", "src/app/entry.js"], "context.read-failed", {
    readText,
    logProcess(level, phase, message, details) {
      seen.push({ level, phase, message, details });
      throw new Error("sink is unavailable");
    }
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].details.error, original);
  assert.equal(seen[0].details.error.cause, cause);
  assert.equal(seen[0].details.operation, "context.query");
  assert.equal(diagnostic.details.error.code, "EACCES");
  assertLoggedStack(diagnostic.details.error.stack, original.stack);
  assert.equal(diagnostic.details.error.cause.message, cause.message);
  assert.equal(diagnostic.details.fileName, "src/app/entry.js");
});

test("context query preserves the stack up to the exact log boundary without altering the source error", t => {
  const { root } = fixture(t);
  for (const suffix of ["", "x"]) {
    const stack = "s".repeat(LOG_DETAIL_LIMITS.text) + suffix;
    const original = Object.assign(new Error("cannot read fixture"), { stack });
    const diagnostic = failure(root, ["--file", "src/app/entry.js"], "context.read-failed", {
      readText() { throw original; }
    });
    assert.equal(original.stack, stack);
    assertLoggedStack(diagnostic.details.error.stack, stack);
  }
});

test("context query bounds and sanitizes failure JSON without consuming hostile serializers", t => {
  const { root } = fixture(t);
  let serialized = false;
  const original = { message: "read failed", password: "NEVER-PRINT-PASSWORD", rawText: "NEVER-PRINT-RAW",
    diagnostic: { token: "NEVER-PRINT-TOKEN", summary: "x".repeat(50000) },
    toJSON() { serialized = true; throw new Error("hostile serialization"); } };
  original.cause = original;
  const diagnostic = failure(root, ["--file", "src/app/entry.js"], "context.read-failed", {
    readText() { throw original; }
  });
  const json = JSON.stringify(diagnostic);
  assert.equal(serialized, false);
  assert.doesNotMatch(json, /NEVER-PRINT/);
  assert.match(json, /Truncated|Circular/);
  assert.ok(json.length < 20000);
  assert.equal(diagnostic.details.error.message, "read failed");
});

test("context query CLI reports a nonzero structured failure and a usable help response", () => {
  const cli = fileURLToPath(new URL("../../tools/context_query.mjs", import.meta.url));
  const invalid = spawnSync(process.execPath, [cli, "--bogus", "x"], { encoding: "utf8" });
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stdout).status, "error");
  assert.equal(invalid.stderr, "");
  const help = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.equal(JSON.parse(help.stdout).status, "help");
});
