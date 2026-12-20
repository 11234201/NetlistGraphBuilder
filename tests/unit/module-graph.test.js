import assert from "node:assert/strict";
import test from "node:test";
import { buildModuleGraph, findModuleCycles, findBoundaryViolations } from "../../tools/module_graph.mjs";

test("module graph parses imports, reexports, dynamic imports and worker URLs without comment/string false positives", () => {
  const source = `
    // import './missing-comment.js';
    const text = "export * from './missing-string.js'";
    const pattern = /import\('missing-regex'\)/;
    import './a.js';
    import /* format */ { a } from './a.js';
    export { a as b } from './a.js';
    export * from './a.js';
    export * as ns from './a.js';
    const lazy = import( /* format */ './a.js');
    const templated = import(\`./a.js\`);
    const nested = \`text \${import('./a.js')}\`;
    new Worker(new URL('./a.js', import.meta.url), { type: 'module' });
    new globalThis.Worker('/src/a.js');
    new SharedWorker('/src/a.js');
    new window.Worker(new URL('./a.js', import.meta.url));
    const WorkerAlias = Worker;
    new WorkerAlias(new URL('./a.js', import.meta.url));
    let AssignedAlias;
    AssignedAlias = Worker;
    new AssignedAlias(new URL('./a.js', import.meta.url));
    new window['Worker'](new URL('./a.js', import.meta.url));
    new URL('./picture.svg', import.meta.url);
  `;
  const { graph, diagnostics } = buildModuleGraph(new Map([["main.js", source], ["a.js", "export const a = 1;"]]));
  assert.deepEqual(diagnostics, []);
  assert.equal(graph.get("main.js").length, 15);
  assert.ok(graph.get("main.js").every((edge) => edge.target === "a.js" && edge.line > 0));
  assert.deepEqual(findModuleCycles(graph), []);
});

test("worker constructor aliases respect lexical scope and shadowed globals", () => {
  const source = `
    function ordinary(Worker) { new Worker('./not-a-module.js'); }
    { const W = Worker; new W(new URL('./a.js', import.meta.url)); }
    { class W {} new W(); }
  `;
  const { graph, diagnostics } = buildModuleGraph(new Map([
    ["main.js", source], ["a.js", "export const a = 1;"]
  ]));
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(graph.get("main.js").map((edge) => edge.target), ["a.js"]);
});

test("worker analysis respects hoisting, var scope, branch flow and global-object shadowing", () => {
  const source = `
    function localConstructor() {
      new Worker('./ordinary.js');
      function Worker() {}
    }
    function shadowedWindow(window) {
      new window.Worker('./ordinary-window.js');
    }
    { var BlockAlias = Worker; }
    new BlockAlias(new URL('./a.js', import.meta.url));
    let ConditionalAlias = Worker;
    if (false) ConditionalAlias = class {};
    new ConditionalAlias(new URL('./a.js', import.meta.url));
  `;
  const { graph, diagnostics } = buildModuleGraph(new Map([
    ["main.js", source], ["a.js", "export const a = 1;"]
  ]));
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(graph.get("main.js").map((edge) => edge.target), ["a.js", "a.js"]);
});

test("conditional Worker constructors preserve dependencies through aliases, nesting and ordinary-class branches", () => {
  const source = [
    "const W = useShared ? SharedWorker : Worker;",
    "new W('/src/app/worker.js');",
    "class Local {}",
    "let Either; Either = flag ? Local : other ? window.Worker : Local;",
    "new Either(new URL('../app/worker.js', import.meta.url));",
    "new (flag ? globalThis.SharedWorker : Local)('/src/app/worker.js');",
    "function shadow(Worker, SharedWorker) { const C = flag ? Worker : SharedWorker; new C(path); }",
    "new (false ? Worker : Local)(new URL('./image.png', import.meta.url));"
  ].join("\n");
  const { graph, diagnostics } = buildModuleGraph(new Map([
    ["layout/entry.js", source], ["app/worker.js", "import '../layout/entry.js';"]
  ]));
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(graph.get("layout/entry.js").map(edge => edge.line), [2, 5, 6]);
  assert.equal(findBoundaryViolations(graph).length, 3);
  assert.deepEqual(findModuleCycles(graph)[0], ["app/worker.js", "layout/entry.js", "app/worker.js"]);
});

test("conditional Worker aliases report opaque and missing entry points with locations", () => {
  const source = "const W = useShared ? SharedWorker : Worker;\nnew W('/src/missing.js');\nnew W(path);";
  const { diagnostics } = buildModuleGraph(new Map([["entry.js", source]]));
  assert.equal(diagnostics.length, 2);
  assert.match(diagnostics[0], /^entry.js:2: unresolved module .*missing.js/);
  assert.match(diagnostics[1], /^entry.js:3: worker entry must use a statically resolvable string/);
});

test("short-circuit Worker aliases follow reachable branches, scope, assignments and opaque paths", () => {
  for (const op of ["??", "||", "&&"]) {
    const source = [
      `const W = custom ${op} Worker;`,
      "new W('/src/missing.js');",
      "new W(path);",
      `new (flag ${op} globalThis.SharedWorker)('/src/app/w.js');`,
      `function shadow(Worker, window) { const C = Worker ${op} window.Worker; new C(path); }`,
      "new (false ?? Worker)(path); new (true || SharedWorker)(path); new (false && Worker)(path);",
      "true || new Worker(path); false && new Worker(path); 0 ?? new Worker(path);",
      "class Ordinary {} new (class {} || Worker)(path); new (Worker && Ordinary)(path);",
      "const Alias = null ?? (false || self.Worker); new Alias('/src/app/w.js');",
      "let C = Worker; flag && (C = Ordinary); new C('/src/app/w.js');"
    ].join("\n");
    const { graph, diagnostics } = buildModuleGraph(new Map([
      ["layout/entry.js", source], ["app/w.js", "import '../layout/entry.js'"]
    ]));
    assert.equal(diagnostics.length, 2, diagnostics.join("\n"));
    assert.match(diagnostics[0], /entry.js:2: unresolved module/);
    assert.match(diagnostics[1], /entry.js:3: worker entry/);
    assert.deepEqual(graph.get("layout/entry.js").map(e => e.line), [4,9,10]);
    assert.equal(findBoundaryViolations(graph).length, 3);
    assert.deepEqual(findModuleCycles(graph)[0], ["app/w.js", "layout/entry.js", "app/w.js"]);
  }
});

test("ordinary constructor values short circuit aliases and logical assignments without Worker false positives", () => {
  const source = [
    "const Local = class {}, LocalFn = function () {}, Alias = Local;",
    "new (Alias ?? Worker)(path); new (LocalFn || SharedWorker)(path);",
    "let W = Local; W ??= Worker; W ||= SharedWorker; new W(path);",
    "let C = Worker; C &&= Local; new C(path);",
    "const fallback = false; let F = fallback; F ??= Worker; F &&= Worker; new F(path);",
    "const Known = flag ? Local : LocalFn; new (Known ?? Worker)(path);",
    "function shadow(globalThis) { const self = {}; new (self ?? globalThis).Worker(path); }",
    "if (flag) { const ordinary = class {}; new (ordinary || SharedWorker)(path); }",
    "let existing = Local; existing ||= new Worker(path); existing ??= new SharedWorker(path);"
  ].join("\n");
  const { graph, diagnostics } = buildModuleGraph(new Map([["main.js", source]]));
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(graph.get("main.js"), []);
});

test("logical assignments and global fallback aliases retain Worker reachability through conditional flow", () => {
  const source = [
    "let W = custom; W ??= Worker; new W(path);",
    "let S = custom; S ||= self.SharedWorker; new S('/src/w.js');",
    "let T = flag; T &&= Worker; new T('/src/w.js');",
    "const root = custom || globalThis; new root.Worker('/src/w.js');",
    "new (custom ?? self)['SharedWorker']('/src/w.js');",
    "const {Worker: A} = flag ? custom : window; new A('/src/w.js');",
    "let env; if (flag) env = globalThis; new env.Worker('/src/w.js');",
    "let mix = flag ? Worker : window; new mix('/src/w.js'); new mix.Worker('/src/w.js');",
    "let maybe; new (maybe ??= Worker)('/src/w.js');",
    "function local(window, Worker) { let C; C ??= window.Worker; C ||= Worker; new C(path); }"
  ].join("\n");
  const { graph, diagnostics } = buildModuleGraph(new Map([["main.js", source], ["w.js", ""]]));
  assert.equal(diagnostics.length, 1, diagnostics.join("\n"));
  assert.match(diagnostics[0], /^main.js:1: worker entry/);
  assert.deepEqual(graph.get("main.js").map(edge => edge.line), [2, 3, 4, 5, 6, 7, 8, 8, 9]);
});

test("ordinary resource URLs are not executable dependency edges", () => {
  const { graph, diagnostics } = buildModuleGraph(new Map([["main.js", "new URL('./missing.js', import.meta.url);"]]));
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(graph.get("main.js"), []);
});

test("app utilities cannot depend on controllers outside the composition root", () => {
  const sources = new Map([
    ["app/helper.js", "import './input_controller.js';"],
    ["app/workbench_controllers.js", "import './input_controller.js';"],
    ["app/input_controller.js", ""]
  ]);
  const { graph, diagnostics } = buildModuleGraph(sources);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(findBoundaryViolations(graph), [
    "app/helper.js:1 --ImportDeclaration--> app/input_controller.js"
  ]);
});

test("app dependency ranks prevent leaf utilities from reaching state or workspace orchestrators", () => {
  const sources = new Map([
    ["app/leaf.js", "import './appState.js';"],
    ["app/appState.js", "import './workspaceArtifactCache.js';"],
    ["app/workspaceArtifactCache.js", ""]
  ]);
  const { graph, diagnostics } = buildModuleGraph(sources);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(findBoundaryViolations(graph), [
    "app/leaf.js:1 --ImportDeclaration--> app/appState.js"
  ]);
});

test("nested layers and reexport barrels cannot hide illegal dependencies", () => {
  const sources = new Map([
    ["layout/deep/adapter.js", "export * from '../../domains/private.js';"],
    ["domains/private.js", "import '../app/main.js';"],
    ["app/main.js", ""]
  ]);
  const { graph, diagnostics } = buildModuleGraph(sources);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(findBoundaryViolations(graph), [
    "domains/private.js:1 --ImportDeclaration--> app/main.js",
    "layout/deep/adapter.js:1 --ExportAllDeclaration--> domains/private.js"
  ]);
});

test("UI can only import the named legacy app helpers", () => {
  const sources = new Map([
    ["ui/allowed.js", "import '../app/quickInput.js'; import '../app/processLog.js';"],
    ["ui/forbidden.js", "import '../app/input_controller.js';"],
    ["app/quickInput.js", ""],
    ["app/processLog.js", ""],
    ["app/input_controller.js", ""]
  ]);
  const { graph, diagnostics } = buildModuleGraph(sources);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(findBoundaryViolations(graph), [
    "ui/forbidden.js:1 --ImportDeclaration--> app/input_controller.js"
  ]);
});

test("legacy UI helper allowlist cannot hide a transitive app dependency", () => {
  const sources = new Map([
    ["ui/view.js", "import '../app/quickInput.js';"],
    ["app/quickInput.js", "export * from './input_controller.js';"],
    ["app/input_controller.js", ""]
  ]);
  const { graph, diagnostics } = buildModuleGraph(sources);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(findBoundaryViolations(graph), [
    "app/quickInput.js:1 --ExportAllDeclaration--> app/input_controller.js"
  ]);
});

test("cycles include a concrete witness across barrels, dynamic imports and self references", () => {
  const { graph } = buildModuleGraph(new Map([
    ["a.js", "export * from './b.js';"], ["b.js", "import('./c.js');"],
    ["c.js", "import './a.js';"], ["self.js", "import './self.js';"], ["isolated.js", ""]
  ]));
  assert.deepEqual(findModuleCycles(graph), [["a.js", "b.js", "c.js", "a.js"], ["self.js", "self.js"]]);
});

test("invalid syntax, unresolved or opaque module requests fail closed", () => {
  for (const source of ["import './missing.js';", "import(target);", "import(`./${target}.js`);", "import 'package';", "export {", "new Worker(target);", "new Worker('./a.js');", "new Worker(new URL('./a.js', location.href));"]) {
    const { diagnostics } = buildModuleGraph(new Map([["a.js", source]]));
    assert.equal(diagnostics.length, 1, source);
    assert.match(diagnostics[0], /^a.js:/);
  }
});
