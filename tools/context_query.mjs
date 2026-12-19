import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import acorn from "./vendor/acorn/acorn.cjs";
import { buildModuleGraph, ELK_WORKER_SCRIPT, isElkWorkerScript, registerElkWorkerScript } from "./module_graph.mjs";
import { createProcessLog, writeProcessLogSafely } from "../src/app/processLog.js";
import { discoverUnitTests } from "./unit_test_discovery.mjs";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const diagnosticContext = new WeakMap();
const identifier = /^[$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*$/u;
const routeStart = "<!-- context-routes:start -->";
const routeEnd = "<!-- context-routes:end -->";
const vendorEntry = "vendor/graphviz/viz.js";

function fail(code, message, context = {}) {
  const error = Object.assign(new Error(message), { code });
  diagnosticContext.set(error, { code, ...context });
  throw error;
}

function annotate(error, code, fileName, context = {}) {
  if (error && (typeof error === "object" || typeof error === "function")) {
    diagnosticContext.set(error, { code, fileName, ...context });
  }
  throw error;
}

function normalizeOptions(options) {
  if (!options || typeof options !== "object" ||
      Object.keys(options).some(key => !["file", "symbol", "limit"].includes(key)) ||
      (typeof options.file === "string") === (typeof options.symbol === "string") ||
      (options.file !== undefined && typeof options.file !== "string")) {
    fail("context.invalid-arguments", "Specify exactly one --file or --symbol.");
  }
  const limit = options.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    fail("context.invalid-limit", "Limit must be an integer from 1 to 100.");
  }
  if (options.symbol !== undefined &&
      (typeof options.symbol !== "string" || options.symbol.length > 128 || !identifier.test(options.symbol))) {
    fail("context.invalid-symbol", "Symbol must be a JavaScript identifier of at most 128 characters.");
  }
  let file;
  if (options.file !== undefined) {
    file = String(options.file).replaceAll("\\", "/");
    if (file.length > 1024 || !/^src\/.+\.m?js$/.test(file) || file.includes(":") ||
        file.split("/").some(part => !part || part === "." || part === "..")) {
      fail("context.invalid-file", "File must be a repository-relative JavaScript path inside src/.");
    }
  }
  return { ...(file ? { file } : { symbol: options.symbol }), limit };
}

export function parseContextArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const option = argv[index];
    if (!["--file", "--symbol", "--limit"].includes(option) ||
        typeof argv[index + 1] !== "string" || Object.hasOwn(options, option.slice(2))) {
      fail("context.invalid-arguments", "Expected --file PATH or --symbol NAME, with optional --limit N.");
    }
    const value = argv[index + 1];
    if (option === "--limit" && !/^[1-9]\d*$/.test(value)) {
      fail("context.invalid-limit", "Limit must be an integer from 1 to 100.");
    }
    options[option.slice(2)] = option === "--limit" ? Number(value) : value;
  }
  return normalizeOptions(options);
}

function inside(root, candidate) {
  const name = relative(root, candidate);
  return name === "" || (!isAbsolute(name) && name !== ".." && !name.startsWith(`..${sep}`));
}

function createReader(root, readText) {
  const base = realpathSync(root);
  function checked(name, scope, exact = false) {
    const path = resolve(base, name);
    const allowed = resolve(base, scope);
    if (!inside(allowed, path) || name.length > 1024) {
      fail("context.path-escape", "Path is outside the allowed query scope.", { fileName: name.slice(0, 1024) });
    }
    let real;
    try { real = realpathSync(path); }
    catch (error) { annotate(error, "context.read-failed", name); }
    if (!inside(allowed, real) || (exact && real !== path)) {
      fail("context.path-escape", "Resolved path is outside the allowed query scope.", { fileName: name });
    }
    return real;
  }
  function read(name, scope, exact = false) {
    const real = checked(name, scope, exact);
    try {
      const text = readText(real, "utf8");
      if (typeof text !== "string") throw new TypeError("Text reader must return a string.");
      return text;
    } catch (error) { annotate(error, "context.read-failed", name); }
  }
  function files(directory, recursive, accept) {
    const result = [];
    const ancestors = new Set();
    function visit(name) {
      const real = checked(name, directory);
      if (ancestors.has(real)) fail("context.path-cycle", "Directory links form a cycle.", { fileName: name });
      ancestors.add(real);
      let entries;
      try { entries = readdirSync(real, { withFileTypes: true }); }
      catch (error) { annotate(error, "context.read-failed", name); }
      for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
        const child = `${name}/${entry.name}`;
        // Validate links before deciding whether to recurse or read a file.
        const childReal = checked(child, directory);
        let stats;
        try { stats = statSync(childReal); }
        catch (error) { annotate(error, "context.read-failed", child); }
        if (stats.isDirectory()) { if (recursive) visit(child); }
        else if (stats.isFile() && accept(child)) result.push(child);
      }
      ancestors.delete(real);
    }
    visit(directory);
    return result.sort();
  }
  return { read, files, checked };
}

function parse(text, fileName) {
  try { return acorn.parse(text, { ecmaVersion: "latest", sourceType: "module", locations: true }); }
  catch (error) {
    annotate(error, "context.syntax-error", fileName,
      error.loc ? { line: error.loc.line, column: error.loc.column } : {});
  }
}

function declarations(ast) {
  const result = [];
  for (const statement of ast.body) {
    const node = statement.declaration || statement;
    if (["FunctionDeclaration", "ClassDeclaration"].includes(node.type) && node.id) {
      result.push({ symbol: node.id.name, line: node.loc.start.line, node });
    } else if (node.type === "VariableDeclaration") {
      for (const declaration of node.declarations) {
        if (declaration.id.type === "Identifier") {
          result.push({ symbol: declaration.id.name, line: declaration.loc.start.line, node: declaration });
        }
      }
    }
  }
  return result;
}

function walk(node, callback) {
  if (!node || typeof node !== "object") return;
  if (node.type) callback(node);
  for (const [key, value] of Object.entries(node)) {
    if (["loc", "start", "end"].includes(key)) continue;
    if (Array.isArray(value)) value.forEach(child => walk(child, callback));
    else if (value && typeof value === "object") walk(value, callback);
  }
}

function literal(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && !node.expressions.length) return node.quasis[0].value.cooked;
  return null;
}

function declaredObject(node) {
  if (node?.type === "ObjectExpression") return node;
  if (node?.type === "CallExpression" && node.arguments.length === 1 &&
      node.callee.type === "MemberExpression" && !node.callee.computed &&
      node.callee.object.name === "Object" && node.callee.property.name === "freeze" &&
      node.arguments[0].type === "ObjectExpression") return node.arguments[0];
  return null;
}

function readRoutes(reader, modules, tests) {
  const fileName = "docs/DEBUGGING.md";
  const text = reader.read(fileName, fileName, true);
  if (text.split(routeStart).length !== 2 || text.split(routeEnd).length !== 2 ||
      text.indexOf(routeStart) > text.indexOf(routeEnd)) {
    fail("context.invalid-map", "DEBUGGING must contain one ordered context-routes marker pair.", { fileName });
  }
  const block = text.split(routeStart)[1].split(routeEnd)[0].trim().split(/\r?\n/);
  if (block[0] !== "| route | file | symbol | tests |" || block[1] !== "| --- | --- | --- | --- |") {
    fail("context.invalid-map", "Context route table has an unsupported header.", { fileName });
  }
  return block.slice(2).map(line => {
    const match = /^\| ([a-z][a-z0-9-]*) \| `([^`]+)` \| `([^`]+)` \| (`[^`]+`(?:, `[^`]+`)*) \|$/.exec(line);
    if (!match) fail("context.invalid-map", "Invalid context route table row.", { fileName });
    const [, route, file, symbol, testCell] = match;
    const testFiles = [...testCell.matchAll(/`([^`]+)`/g)].map(item => item[1]);
    if (!modules.has(file) || !declarations(modules.get(file)).some(item => item.symbol === symbol) ||
        !testFiles.every(test => tests.has(test)) || !text.split(/\r?\n/).includes(`### ${route}`)) {
      fail("context.stale-map", "Context route refers to a missing file, symbol, test or heading.", { fileName, route, target: file });
    }
    return { route, file, symbol, tests: testFiles, evidence: "manual-map", document: `${fileName}#${route}` };
  });
}

function group(items, limit) {
  const unique = [...new Map(items.map(item => [JSON.stringify(item), item])).values()];
  unique.sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0);
  let truncated = unique.length > limit;
  const selected = unique.slice(0, limit).map(item => Object.fromEntries(Object.entries(item).map(([key, value]) => {
    if (typeof value === "string" && value.length > 512) {
      truncated = true;
      return [key, `${value.slice(0, 512)}[Truncated]`];
    }
    return [key, value];
  })));
  return { items: selected, total: unique.length, truncated };
}

/** Read-only query; query paths are parsed, never dynamically loaded as modules. */
export function queryContext(options, { root = repositoryRoot, readText = readFileSync } = {}) {
  const query = normalizeOptions(options);
  const reader = createReader(root, readText);
  if (query.file) reader.checked(query.file, "src");
  const modules = new Map(), sources = new Map();
  for (const file of reader.files("src", true, name => /\.m?js$/.test(name))) {
    const text = reader.read(file, "src");
    modules.set(file, parse(text, file));
    sources.set(file.slice(4), text);
  }
  // Graphviz is an ES module. ELK is an opaque classic script and must
  // pass the same exact-path check without reading the bundle.
  if (sources.has("platform/graphviz_vendor.js")) {
    const text = reader.read(vendorEntry, vendorEntry, true);
    parse(text, vendorEntry);
    sources.set("../vendor/graphviz/viz.js", text);
  }
  if (sources.has(ELK_WORKER_SCRIPT.importer)) {
    const script = posix.normalize(`src/${ELK_WORKER_SCRIPT.target}`);
    reader.checked(script, script, true);
    try { registerElkWorkerScript(sources, resolve(root, "src")); }
    catch (error) { annotate(error, "context.read-failed", script); }
  }
  const { graph, diagnostics } = buildModuleGraph(sources);
  // Resolution can find an already indexed vendor node through other specifiers.
  // Keep this reader's external-source allowance narrower than mere resolution.
  for (const [file, edges] of graph) {
    for (const edge of edges) {
      const allowedVendor = file === "platform/graphviz_vendor.js" &&
        edge.target === "../vendor/graphviz/viz.js" &&
        edge.specifier === "../../vendor/graphviz/viz.js" && edge.kind === "ImportDeclaration";
      if ((!modules.has(`src/${file}`) || !modules.has(`src/${edge.target}`)) && !allowedVendor && !isElkWorkerScript(file, edge)) {
        diagnostics.push(`${file}:${edge.line}: external module edge is outside the allowed vendor exception`);
      }
    }
  }
  if (diagnostics.length) {
    fail("context.module-graph", "Runtime module dependencies could not be completely resolved.",
      { diagnostics: diagnostics.slice(0, 20), total: diagnostics.length });
  }
  const testAsts = new Map();
  let unitFiles;
  try { unitFiles = discoverUnitTests(root); }
  catch (error) {
    annotate(error, error.code === "test.path-escape" ? "context.path-escape" : "context.read-failed",
      error.fileName || "tests/unit");
  }
  for (const file of unitFiles) {
    testAsts.set(file, parse(reader.read(file, "tests/unit"), file));
  }
  const routes = readRoutes(reader, modules, testAsts);
  const targets = query.file
    ? modules.has(query.file) ? [{ file: query.file, line: 1 }] : []
    : [...modules].flatMap(([file, ast]) => declarations(ast)
      .filter(item => item.symbol === query.symbol)
      .map(({ symbol, line }) => ({ file, symbol, line })));
  if (!targets.length) fail("context.target-not-found", "No matching source module or module-level declaration.");
  const targetFiles = new Set(targets.map(item => item.file));
  const dependencies = [], importers = [], tests = [], ports = [], symbols = [];
  const mappings = routes.filter(route => targetFiles.has(route.file));
  const publicFile = name => posix.normalize(`src/${name}`);
  for (const [file, edges] of graph) {
    for (const edge of edges) {
      const item = { file: publicFile(file), target: publicFile(edge.target), line: edge.line,
        kind: edge.kind, evidence: "ast-module-dependency" };
      if (targetFiles.has(item.file)) dependencies.push(item);
      if (targetFiles.has(item.target)) importers.push(item);
    }
  }
  for (const file of targetFiles) {
    for (const declaration of declarations(modules.get(file))) {
      symbols.push({ file, symbol: declaration.symbol, line: declaration.line, evidence: "module-declaration" });
      if (!declaration.symbol.endsWith("Ports")) continue;
      const object = declaredObject(declaration.node.init);
      if (!object) {
        ports.push({ file, declaration: declaration.symbol, capability: "<unknown>", name: "<unknown>",
          line: declaration.line, evidence: "declared-port" });
        continue;
      }
      for (const property of object.properties) {
        const capability = property.computed ? literal(property.key) : property.key?.name || literal(property.key);
        if (property.type === "SpreadElement" || !capability) {
          ports.push({ file, declaration: declaration.symbol, capability: "<unknown>", name: "<unknown>",
            line: property.loc.start.line, evidence: "declared-port" });
          continue;
        }
        if (!["state", "services", "elements"].includes(capability)) continue;
        const values = property.value?.type === "ArrayExpression" ? property.value.elements : [null];
        for (const value of values) {
          ports.push({ file, declaration: declaration.symbol, capability, name: literal(value) ?? "<unknown>",
            line: value?.loc.start.line ?? property.loc.start.line, evidence: "declared-port" });
        }
      }
    }
  }
  for (const [file, ast] of testAsts) {
    walk(ast, node => {
      const expression = ["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type)
        ? node.source : node.type === "ImportExpression" ? node.source : null;
      const request = literal(expression);
      if (!request || (!request.startsWith(".") && !request.startsWith("/src/"))) return;
      let path;
      try { path = decodeURIComponent(request.split(/[?#]/)[0]); }
      catch (error) { annotate(error, "context.invalid-test-import", file); }
      const target = posix.normalize(path.startsWith("/src/") ? path.slice(1) : posix.join(posix.dirname(file), path));
      if (target.startsWith("src/") && !modules.has(target)) {
        fail("context.stale-test-import", "Unit test refers to a missing source module.", { fileName: file, target });
      }
      if (targetFiles.has(target)) tests.push({ file, target, line: node.loc.start.line, evidence: "ast-direct-test-import" });
    });
  }
  for (const mapping of mappings) {
    for (const file of mapping.tests) tests.push({ file, target: mapping.file, route: mapping.route, evidence: "manual-map" });
  }
  const result = { query, targets: group(targets, query.limit), dependencies: group(dependencies, query.limit),
    importers: group(importers, query.limit), tests: group(tests, query.limit),
    mappings: group(mappings.map(({ tests: _tests, ...mapping }) => mapping), query.limit),
    ports: group(ports, query.limit), symbols: group(symbols, query.limit) };
  const ambiguous = !!query.symbol && targets.length > 1;
  const truncated = Object.values(result).some(value => value?.truncated);
  const incomplete = ambiguous || truncated || ports.some(item => item.name === "<unknown>");
  return { status: incomplete ? "partial" : "ok", incomplete, ambiguous, ...result,
    limitations: [
      "AST edges describe module dependencies, not a complete function call graph or impact set.",
      "Symbol lookup covers module-level named function, class and simple variable declarations.",
      "Test candidates cover direct imports in tests/unit/**/*.test.js and the maintained manual map; other coverage is unknown.",
      "Dynamic actions and injected callbacks remain unknown; inspect controller ports and src/app/workbench_controllers.js.",
      "Declared ports name capabilities, not verified runtime callees. Query results never replace required test gates."
    ] };
}

/** The only failure-reporting boundary; queryContext retains original thrown errors. */
export function runContextQuery(argv, options = {}) {
  try {
    if (argv.length === 1 && argv[0] === "--help") {
      return { exitCode: 0, output: { status: "help", usage: "node tools/context_query.mjs (--file src/PATH.js | --symbol NAME) [--limit 1..100]" } };
    }
    return { exitCode: 0, output: queryContext(parseContextArgs(argv), options) };
  } catch (error) {
    const context = error && (typeof error === "object" || typeof error === "function")
      ? diagnosticContext.get(error) : null;
    const details = { operation: "context.query", code: "context.query-failed", ...context, error };
    const log = createProcessLog({ capacity: 1 });
    const entry = { level: "error", phase: "runtime", message: "Context query failed", details };
    log.append(entry);
    if (options.logProcess) writeProcessLogSafely(options.logProcess, entry.level, entry.phase, entry.message, details);
    return { exitCode: 1, output: { status: "error", diagnostic: log.entries()[0] } };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { exitCode, output } = runContextQuery(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  process.exitCode = exitCode;
}
