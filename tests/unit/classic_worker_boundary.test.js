import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildModuleGraph, findBoundaryViolations, readModuleSources } from "../../tools/module_graph.mjs";
import { queryContext } from "../../tools/context_query.mjs";

const worker = "platform/elk_worker.js";
const target = "../vendor/elkjs-0.11.1/lib/elk.bundled.js";
const specifier = "../" + target;
const script = `self.importScripts("${specifier}");`;
function analyze(source, name = worker) {
  return buildModuleGraph(new Map([[name, source], [target, "opaque classic bundle"], ["platform/local.js", ""]]));
}

test("the runtime graph includes every shipped Worker and the classic ELK script", () => {
  const { graph, diagnostics } = buildModuleGraph(readModuleSources(fileURLToPath(new URL("../../src/", import.meta.url))));
  assert.deepEqual(diagnostics, []);
  const edges = [...graph.values()].flat();
  assert.deepEqual(edges.filter(edge => edge.kind === "worker entry").map(edge => edge.target).sort(), [
    "app/show_path_worker.js", "app/workspace_compute_controller.js",
    "domains/aig/parse_worker.js", "domains/aig/structure_worker.js",
    "domains/netlist/golden_export_worker.js", "domains/netlist/parse_worker.js", "domains/netlist/reconvergence_worker.js",
    "layout/native_layout_worker.js", "platform/elk_worker.js", "platform/graphviz_worker.js"
  ]);
  assert.deepEqual(graph.get(worker).filter(edge => edge.kind === "importScripts").map(edge => edge.target), [target]);
});

test("nested defaults and computed destructuring keys retain Worker dependencies and lexical shadowing", () => {
  const source = `
    function run({ worker = () => new Worker('/src/a.js') } = {}) {}
    const { [new Worker('/src/b.js')]: [factory = () => new Worker('/src/c.js')] } = options;
    const fn = (make = () => new Worker('/src/d.js')) => make();
    const { Worker: Spawn } = globalThis;
    let task;
    ({ task = new Spawn('/src/e.js') } = options);
    function local(Worker, { a = new Worker(ignored) }) {}
    try { run(); } catch ({ [new Worker('/src/f.js')]: value }) {}
  `;
  const names = ["a.js", "b.js", "c.js", "d.js", "e.js", "f.js"];
  const { graph, diagnostics } = buildModuleGraph(new Map([["main.js", source], ...names.map(name => [name, ""])]));
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(graph.get("main.js").map(edge => edge.target), names);
  for (const bad of ["function run({ start = () => new Worker(url) }) {}",
    "const { [new Worker(url)]: value } = options;", "function start(cb = () => importScripts(url)) {}"]) {
    assert.equal(analyze(bad).diagnostics.length, 1, bad);
  }
});

test("the classic ELK dependency is a single local leaf and cannot authorize other module edges", () => {
  const { graph, diagnostics } = analyze(script);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(graph.get(worker), [{ kind: "importScripts", line: 1, target, specifier }]);
  assert.deepEqual(graph.get(target), []);
  assert.deepEqual(findBoundaryViolations(graph), []);
  assert.match(analyze(script, "app/other.js").diagnostics[0], /forbidden importScripts/);
  for (const source of [
    `import "${specifier}";`, `import("${specifier}");`,
    `new Worker(new URL("${specifier}", import.meta.url));`, `self.importScripts("${specifier}?v=1");`,
    "importScripts('./local.js');", "self.importScripts('https://example.test/elk.js');",
    "globalThis.importScripts('//example.test/elk.js');", "self['importScripts'](scriptName);",
    "self.importScripts('./' + name);", "importScripts();", "importScripts(...list);",
    `self.importScripts("${specifier}", "./local.js");`,
    "const load = self.importScripts; load(name);", "const { importScripts: load } = self; load(name);",
    "const scope = globalThis; scope.importScripts(name);", "globalThis.self.importScripts(target);",
    "self['import' + 'Scripts'](name);"
  ]) {
    const result = analyze(source);
    assert.match(result.diagnostics[0], /^platform\/elk_worker\.js:1:/, source);
    assert.deepEqual(result.graph.get(worker), [], source);
  }
});

test("classic worker checks ignore comments, strings and locally shadowed script loaders", () => {
  const { graph, diagnostics } = analyze(`
    // importScripts(unresolved);
    const text = "self.importScripts('./wrong.js');";
    function run(self, importScripts) { self.importScripts(text); importScripts(text); }
  `);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(graph.get(worker), []);
});

test("architecture and context query require a real local ELK file without reading its source", t => {
  const root = mkdtempSync(join(tmpdir(), "ngb-classic-worker-")), src = join(root, "src");
  t.after(() => {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
    rmSync(root, { recursive: true, force: true });
  });
  const write = (file, contents) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };
  write(join(src, worker), script);
  assert.throws(() => readModuleSources(src), { code: "ENOENT" });
  const asset = join(src, target);
  write(asset, "");
  assert.throws(() => readModuleSources(src), /Missing ELK worker script/);
  write(asset, "opaque classic script, not module syntax");
  const sources = readModuleSources(src);
  assert.equal(sources.get(target), "");
  assert.deepEqual(buildModuleGraph(sources).diagnostics, []);
  write(join(root, "docs/DEBUGGING.md"), [
    "# Routes", "<!-- context-routes:start -->", "| route | file | symbol | tests |",
    "| --- | --- | --- | --- |", "<!-- context-routes:end -->", ""
  ].join("\n"));
  mkdirSync(join(root, "tests/unit"), { recursive: true });
  const result = queryContext({ file: "src/" + worker }, { root, readText(file, encoding) {
    assert.notEqual(file, asset);
    return readFileSync(file, encoding);
  } });
  assert.ok(result.dependencies.items.some(item => item.target === target.slice(3) && item.kind === "importScripts"));
});
