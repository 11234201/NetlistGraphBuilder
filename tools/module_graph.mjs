import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import acorn from "./vendor/acorn/acorn.cjs";

// Pinned, dependency-free ES module. No other module may import this distribution.
// readModuleSources includes its real source; the unit suite also verifies its manifest hash.
const GRAPHVIZ_VENDOR_IMPORT = Object.freeze({
  importer: "platform/graphviz_vendor.js", target: "../vendor/graphviz/viz.js",
  specifier: "../../vendor/graphviz/viz.js", kind: "ImportDeclaration"
});

// ELK is a pinned classic UMD script, not an ES module. Treat it as a leaf
// after checking the exact local asset, without loading its body into Acorn.
export const ELK_WORKER_SCRIPT = Object.freeze({
  importer: "platform/elk_worker.js", target: "../vendor/elkjs-0.11.1/lib/elk.bundled.js",
  specifier: "../../vendor/elkjs-0.11.1/lib/elk.bundled.js", kind: "importScripts"
});

export function registerElkWorkerScript(sources, root) {
  if (!sources.has(ELK_WORKER_SCRIPT.importer)) return;
  const file = join(realpathSync(root), ELK_WORKER_SCRIPT.target);
  if (realpathSync(file) !== file) throw new Error(`ELK worker script must resolve to the pinned file: ${file}`);
  const stat = statSync(file);
  if (!stat.isFile() || !stat.size) throw new Error(`Missing ELK worker script: ${file}`);
  sources.set(ELK_WORKER_SCRIPT.target, "");
}

export function readModuleSources(root) {
  const sources = new Map();
  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) visit(path);
      else if (/\.(?:m?js)$/.test(entry.name)) {
        sources.set(relative(root, path).split(sep).join("/"), readFileSync(path, "utf8"));
      }
    }
  }
  visit(root);
  if (sources.has(GRAPHVIZ_VENDOR_IMPORT.importer)) {
    sources.set(GRAPHVIZ_VENDOR_IMPORT.target, readFileSync(join(root, GRAPHVIZ_VENDOR_IMPORT.target), "utf8"));
  }
  registerElkWorkerScript(sources, root);
  return sources;
}

export function buildModuleGraph(sources) {
  const graph = new Map([...sources.keys()].sort().map((name) => [name, []]));
  const diagnostics = [];
  for (const [name, source] of sources) {
    if (name === ELK_WORKER_SCRIPT.target) continue;
    let ast;
    try { ast = acorn.parse(source, { ecmaVersion: "latest", sourceType: "module", locations: true }); }
    catch (error) { diagnostics.push(`${name}: ${error.message}`); continue; }
    const { constructors, scriptCalls, indirectScripts } = findWorkerRequests(ast);
    function dependency(node, expression, kind) {
      const specifier = literalString(expression);
      if (specifier === null) {
        diagnostics.push(`${name}:${node.loc.start.line}: ${kind} must use a statically resolvable string`);
        return;
      }
      const rooted = specifier.startsWith("/src/");
      if (!specifier.startsWith(".") && !rooted) {
        diagnostics.push(`${name}:${node.loc.start.line}: non-local module ${specifier}`);
        return;
      }
      let target;
      try {
        const path = decodeURIComponent(specifier.split(/[?#]/)[0]);
        target = rooted ? posix.normalize(path.slice(5)) : posix.normalize(posix.join(posix.dirname(name), path));
      }
      catch { diagnostics.push(`${name}:${node.loc.start.line}: invalid module URL ${specifier}`); return; }
      if ((target === ELK_WORKER_SCRIPT.target || kind === ELK_WORKER_SCRIPT.kind) &&
          !isElkWorkerScript(name, { target, specifier, kind })) {
        diagnostics.push(`${name}:${node.loc.start.line}: forbidden ${kind} dependency ${specifier}`);
        return;
      }
      if (isGraphvizVendorImport(name, { target, specifier, kind })) {
        if (!graph.has(target)) graph.set(target, []);
      } else if (!graph.has(target)) {
        diagnostics.push(`${name}:${node.loc.start.line}: unresolved module ${specifier} -> ${target}`);
        return;
      }
      graph.get(name).push({ target, kind, line: node.loc.start.line, specifier });
    }
    walk(ast, (node) => {
      if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type) && node.source) {
        dependency(node, node.source, node.type);
      } else if (node.type === "ImportExpression") {
        dependency(node, node.source, "dynamic import");
      } else if (indirectScripts.has(node)) {
        diagnostics.push(`${name}:${node.loc.start.line}: importScripts must be called directly`);
      } else if (scriptCalls.has(node)) {
        if (node.arguments.length !== 1) diagnostics.push(`${name}:${node.loc.start.line}: importScripts requires one fixed script`);
        else dependency(node, node.arguments[0], ELK_WORKER_SCRIPT.kind);
      } else if (node.type === "NewExpression" && constructors.has(node)) {
        const entry = node.arguments[0];
        if (entry?.type === "NewExpression" && entry.callee.name === "URL") {
          if (!isImportMetaUrl(entry.arguments[1])) diagnostics.push(`${name}:${node.loc.start.line}: worker URL must be relative to import.meta.url`);
          else dependency(node, entry.arguments[0], "worker entry");
        } else if (literalString(entry)?.startsWith(".")) {
          diagnostics.push(`${name}:${node.loc.start.line}: relative worker entry must use new URL(path, import.meta.url)`);
        } else dependency(node, entry, "worker entry");
      }
    });
    graph.get(name).sort((a, b) => a.target.localeCompare(b.target) || a.line - b.line);
  }
  return { graph, diagnostics: diagnostics.sort() };
}

export function findModuleCycles(graph) {
  const visited = new Set(), active = new Map(), stack = [], cycles = [];
  function visit(name) {
    visited.add(name);
    active.set(name, stack.length);
    stack.push(name);
    for (const { target } of graph.get(name)) {
      if (active.has(target)) cycles.push([...stack.slice(active.get(target)), target]);
      else if (!visited.has(target)) visit(target);
    }
    stack.pop();
    active.delete(name);
  }
  for (const name of [...graph.keys()].sort()) if (!visited.has(name)) visit(name);
  return cycles;
}

export function findBoundaryViolations(graph) {
  const uiAppCompatibilityModules = new Set([
    "app/processLog.js",
    "app/quickInput.js"
  ]);
  const layerDependencies = {
    contracts: ["contracts", "foundation"],
    foundation: ["foundation"],
    application: ["application", "contracts", "foundation", "diagram", "layout", "render"],
    layout: ["layout", "contracts", "foundation"],
    render: ["render", "layout", "contracts", "foundation"],
    diagram: ["diagram", "layout", "contracts", "foundation"],
    domains: ["domains", "infer", "netlist", "parser", "search", "analysis", "timing", "layout", "render", "contracts", "foundation"],
    parser: ["parser", "netlist", "contracts", "foundation"],
    netlist: ["netlist", "infer", "contracts", "foundation"],
    infer: ["infer", "contracts", "foundation"],
    analysis: ["analysis", "netlist", "infer", "contracts", "foundation"],
    search: ["search", "netlist", "contracts", "foundation"],
    timing: ["timing", "contracts", "foundation"],
    persistence: ["persistence", "infer", "contracts", "foundation"],
    platform: ["platform", "contracts", "foundation"],
    ui: ["ui", "layout", "infer", "search", "timing", "contracts", "foundation"],
    bootstrap: ["bootstrap", "domains", "contracts", "foundation"]
  };
  const violations = [];
  for (const [source, edges] of graph) {
    const owner = source.split("/")[0];
    for (const edge of edges) {
      if (isGraphvizVendorImport(source, edge) || isElkWorkerScript(source, edge)) continue;
      const layer = edge.target.split("/")[0];
      let forbidden = edge.target === "app/main.js";
      // Domain presentation produces scene data; mounting is a UI boundary.
      if (owner === "domains" && edge.target === "render/progressiveSvgRenderer.js") forbidden = true;
      // UI may render Cell Config enums, but inference belongs to a domain query.
      if (owner === "ui" && edge.target === "infer/defaultCellRules.js") forbidden = true;
      if (owner === "app" && edge.target.startsWith("app/")) {
        forbidden ||= appModuleRank(source) < appModuleRank(edge.target);
      }
      if (owner === "ui" && layer === "app") forbidden ||= !uiAppCompatibilityModules.has(edge.target);
      else if (owner !== "app") forbidden ||= !Object.hasOwn(layerDependencies, owner) || !layerDependencies[owner].includes(layer);
      if (uiAppCompatibilityModules.has(source)) {
        forbidden ||= !["contracts", "foundation"].includes(layer);
      }
      if (forbidden) violations.push(`${source}:${edge.line} --${edge.kind}--> ${edge.target}`);
    }
  }
  return violations;
}

function isGraphvizVendorImport(source, edge) {
  return source === GRAPHVIZ_VENDOR_IMPORT.importer && edge.target === GRAPHVIZ_VENDOR_IMPORT.target &&
    edge.specifier === GRAPHVIZ_VENDOR_IMPORT.specifier && edge.kind === GRAPHVIZ_VENDOR_IMPORT.kind;
}

export function isElkWorkerScript(source, edge) {
  return source === ELK_WORKER_SCRIPT.importer && edge.target === ELK_WORKER_SCRIPT.target &&
    edge.specifier === ELK_WORKER_SCRIPT.specifier && edge.kind === ELK_WORKER_SCRIPT.kind;
}

function appModuleRank(name) {
  if (["app/main.js", "app/workbench_controllers.js"].includes(name)) return 3;
  if (/_controller\.js$/.test(name)) return 2;
  if (new Set([
    "app/appState.js", "app/compareWorkspace.js", "app/layoutGoldenImport.js", "app/moduleWorkspace.js",
    "app/sessionState.js", "app/startupController.js", "app/viewHistory.js", "app/viewHistoryTransaction.js",
    "app/workspace_identity.js", "app/workspace_inputs.js", "app/compare_view_session_bridge.js",
    "app/single_view_session_bridge.js", "app/history_restore_executor.js",
    "app/workbench_io_assembly.js", "app/workbench_navigation_assembly.js", "app/workbench_canvas_assembly.js"
  ]).has(name)) return 1;
  return 0;
}

function findWorkerRequests(ast) {
  const constructors = new WeakSet(), scriptCalls = new WeakSet(), indirectScripts = new WeakSet();
  const GLOBAL_OBJECT = Symbol("global-object");
  const SCRIPT_LOADER = Symbol("importScripts");
  const root = {
    parent: null,
    functionScope: null,
    bindings: new Map([
      ["Worker", true], ["SharedWorker", true],
      ["window", GLOBAL_OBJECT], ["globalThis", GLOBAL_OBJECT], ["self", GLOBAL_OBJECT],
      ["importScripts", SCRIPT_LOADER]
    ])
  };
  root.functionScope = root;
  visit(ast, root);
  return { constructors, scriptCalls, indirectScripts };

  function visit(node, scope, conditional = false) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach((item) => visit(item, scope, conditional)); return; }
    if (node.type === "Program") {
      predeclareStatements(node.body, scope);
      collectVarDeclarations(node, scope);
      visit(node.body, scope, conditional);
      return;
    }
    if (node.type === "BlockStatement") {
      const block = { parent: scope, functionScope: scope.functionScope, bindings: new Map() };
      predeclareStatements(node.body, block);
      visit(node.body, block, conditional);
      return;
    }
    if (["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type)) {
      const functionScope = { parent: scope, functionScope: null, bindings: new Map() };
      functionScope.functionScope = functionScope;
      if (node.type === "FunctionExpression" && node.id) declarePattern(node.id, functionScope, false);
      node.params.forEach((parameter) => declarePattern(parameter, functionScope, false));
      node.params.forEach((parameter) => assignPattern(parameter, functionScope, false, false));
      collectVarDeclarations(node.body, functionScope);
      visit(node.body, functionScope, false);
      return;
    }
    if (node.type === "ImportDeclaration") {
      node.specifiers.forEach((specifier) => declarePattern(specifier.local, scope, false));
      return;
    }
    if (node.type === "VariableDeclaration") {
      for (const declaration of node.declarations) {
        visit(declaration.init, scope, conditional);
        const declarationScope = node.kind === "var" ? scope.functionScope : scope;
        assignPattern(declaration.id, declarationScope, bindingValue(declaration.init, scope), conditional, scope);
      }
      return;
    }
    if (node.type === "AssignmentExpression") {
      visit(node.right, scope, conditional);
      if (node.operator === "=" && ["Identifier", "ArrayPattern", "ObjectPattern"].includes(node.left.type)) {
        assignPattern(node.left, scope, bindingValue(node.right, scope), conditional);
      } else visit(node.left, scope, conditional);
      return;
    }
    if (node.type === "IfStatement") {
      visit(node.test, scope, conditional);
      if (node.test.type === "Literal" && node.test.value === false) {
        visit(node.alternate, scope, conditional);
      } else if (node.test.type === "Literal" && node.test.value === true) {
        visit(node.consequent, scope, conditional);
      } else {
        visit(node.consequent, scope, true);
        visit(node.alternate, scope, true);
      }
      return;
    }
    if (node.type === "ConditionalExpression") {
      visit(node.test, scope, conditional);
      visit(node.consequent, scope, true);
      visit(node.alternate, scope, true);
      return;
    }
    if (node.type === "CatchClause") {
      const catchScope = { parent: scope, functionScope: scope.functionScope, bindings: new Map() };
      declarePattern(node.param, catchScope, false);
      assignPattern(node.param, catchScope, false, false);
      visit(node.body, catchScope, conditional);
      return;
    }
    if (node.type === "CallExpression" && resolvesScript(node.callee, scope)) {
      scriptCalls.add(node);
      visit(node.arguments, scope, conditional);
      return;
    }
    if (node.type === "CallExpression" && node.callee.computed && isGlobal(node.callee.object, scope) &&
        literalString(node.callee.property) === null) indirectScripts.add(node);
    if (resolvesScript(node, scope)) indirectScripts.add(node);
    if (node.type === "NewExpression" && resolvesWorker(node.callee, scope)) constructors.add(node);
    for (const [key, value] of Object.entries(node)) {
      if (["type", "start", "end", "loc"].includes(key)) continue;
      if (!node.computed && ((node.type === "MemberExpression" && key === "property") ||
          (node.type === "Property" && key === "key"))) continue;
      const childConditional = conditional || ["WhileStatement", "DoWhileStatement", "ForStatement", "ForInStatement", "ForOfStatement"].includes(node.type);
      visit(value, scope, childConditional);
    }
  }

  function bindingValue(node, scope) {
    if (isGlobal(node, scope)) return GLOBAL_OBJECT;
    return resolvesWorker(node, scope);
  }

  function isGlobal(node, scope) {
    if (node?.type === "Identifier") return resolveBinding(node.name, scope) === GLOBAL_OBJECT;
    if (node?.type !== "MemberExpression") return false;
    const key = node.computed ? literalString(node.property) : node.property?.name;
    return ["self", "window", "globalThis"].includes(key) && isGlobal(node.object, scope);
  }

  function resolvesScript(node, scope) {
    if (node?.type === "Identifier") return resolveBinding(node.name, scope) === SCRIPT_LOADER;
    if (node?.type !== "MemberExpression" || !isGlobal(node.object, scope)) return false;
    return (node.computed ? literalString(node.property) : node.property?.name) === "importScripts";
  }

  function resolvesWorker(node, scope) {
    if (node?.type === "Identifier") return resolveBinding(node.name, scope) === true;
    if (node?.type === "ConditionalExpression") {
      // Either reachable branch can start a Worker. Resolve nested aliases
      // at the expression's lexical scope, including direct new (a ? B : C).
      if (node.test.type === "Literal") return resolvesWorker(node.test.value ? node.consequent : node.alternate, scope);
      return resolvesWorker(node.consequent, scope) || resolvesWorker(node.alternate, scope);
    }
    if (node?.type !== "MemberExpression" || !isGlobal(node.object, scope)) return false;
    const property = node.computed ? literalString(node.property) : node.property?.name;
    return ["Worker", "SharedWorker"].includes(property);
  }

  function resolveBinding(name, scope) {
    for (let current = scope; current; current = current.parent) {
      if (current.bindings.has(name)) return current.bindings.get(name);
    }
    return false;
  }

  function assignBinding(name, value, scope, conditional = false) {
    for (let current = scope; current; current = current.parent) {
      if (current.bindings.has(name)) {
        current.bindings.set(name, conditional ? current.bindings.get(name) === true || value === true : value);
        return;
      }
    }
    scope.bindings.set(name, conditional ? value === true : value);
  }

  // Defaults and computed keys are executable expressions. A var declaration
  // binds in its function but evaluates them in the surrounding lexical scope.
  function assignPattern(pattern, scope, value, conditional, evaluation = scope) {
    if (!pattern) return;
    const assign = (target, next = false) => assignPattern(target, scope, next, conditional, evaluation);
    if (pattern.type === "Identifier") { assignBinding(pattern.name, value, scope, conditional); return; }
    if (pattern.type === "RestElement") { assign(pattern.argument); return; }
    if (pattern.type === "AssignmentPattern") {
      visit(pattern.right, evaluation, true);
      assign(pattern.left, value || bindingValue(pattern.right, evaluation));
      return;
    }
    if (pattern.type === "ArrayPattern") pattern.elements.forEach(item => assign(item));
    if (pattern.type === "ObjectPattern") for (const property of pattern.properties) {
      if (property.type === "RestElement") { assign(property.argument); continue; }
      if (property.computed) visit(property.key, evaluation, conditional);
      const key = property.computed ? literalString(property.key) : property.key.name || property.key.value;
      if (value === GLOBAL_OBJECT && key === "importScripts") indirectScripts.add(property);
      assign(property.value, value === GLOBAL_OBJECT && ["Worker", "SharedWorker"].includes(key));
    }
    if (pattern.type === "MemberExpression") visit(pattern, evaluation, conditional);
  }

  function declarePattern(pattern, scope, value) {
    if (!pattern) return;
    if (pattern.type === "Identifier") { scope.bindings.set(pattern.name, value); return; }
    if (pattern.type === "RestElement") { declarePattern(pattern.argument, scope, false); return; }
    if (pattern.type === "AssignmentPattern") { declarePattern(pattern.left, scope, false); return; }
    if (pattern.type === "ArrayPattern") pattern.elements.forEach((item) => declarePattern(item, scope, false));
    if (pattern.type === "ObjectPattern") pattern.properties.forEach((property) =>
      declarePattern(property.type === "RestElement" ? property.argument : property.value, scope, false));
  }

  function predeclareStatements(statements, scope) {
    for (const statement of statements || []) {
      if (statement.type === "ImportDeclaration") {
        statement.specifiers.forEach((specifier) => declarePattern(specifier.local, scope, false));
      } else if (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") {
        declarePattern(statement.id, scope, false);
      } else if (statement.type === "VariableDeclaration" && statement.kind !== "var") {
        statement.declarations.forEach((declaration) => declarePattern(declaration.id, scope, false));
      }
    }
  }

  function collectVarDeclarations(node, functionScope) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach((item) => collectVarDeclarations(item, functionScope)); return; }
    if (["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type)) return;
    if (node.type === "VariableDeclaration" && node.kind === "var") {
      node.declarations.forEach((declaration) => declarePattern(declaration.id, functionScope, false));
    }
    for (const [key, value] of Object.entries(node)) {
      if (["type", "start", "end", "loc"].includes(key)) continue;
      collectVarDeclarations(value, functionScope);
    }
  }
}

function literalString(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

function isImportMetaUrl(node) {
  return node?.type === "MemberExpression" && !node.computed && node.property.name === "url" &&
    node.object.type === "MetaProperty" && node.object.meta.name === "import" && node.object.property.name === "meta";
}

function walk(node, callback) {
  if (!node || typeof node !== "object") return;
  if (node.type) callback(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach((item) => walk(item, callback));
    else if (value && typeof value === "object") walk(value, callback);
  }
}
