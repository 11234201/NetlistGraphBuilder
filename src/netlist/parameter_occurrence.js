import { createParameterEnvironment } from "./parameter_environment.js";

export function createModuleParameterEnvironment(module, cell = null, parentEnvironment = null) {
  const specification = cell?.parameterOverrides;
  const overrides = specification?.kind === "positional"
    ? specification.entries.map((entry) => entry.useDefault ? undefined : entry.expression)
    : new Map((specification?.entries || []).filter((entry) => entry.name && !entry.useDefault)
      .map((entry) => [entry.name, entry.expression]));
  return createParameterEnvironment(module.parameters, overrides, {
    moduleName: module.name,
    overrideEnvironment: parentEnvironment
  });
}

export function resolveDeclarationRange(declaration, environment) {
  if (declaration.range) return declaration.range;
  return declaration.rangeExpression ? environment.resolveRange(declaration.rangeExpression).range : null;
}

export function resolveOccurrenceParameterEnvironment(module, library, rootName, path) {
  if (!rootName || !Array.isArray(path) || path.length === 0) return createModuleParameterEnvironment(module);
  if (path.length > 128) return null;
  const modules = library instanceof Map ? [...library.values()] : Array.isArray(library) ? library : [];
  const byName = new Map(modules.map((entry) => [entry.name, entry]));
  const bySource = new Map();
  for (const entry of modules) {
    if (!entry.sourceFile) continue;
    for (const name of [entry.name, entry.originalName]) {
      if (name) bySource.set(JSON.stringify([entry.sourceFile, name]), entry);
    }
  }
  let current = byName.get(rootName);
  if (!current) return null;
  let environment = createModuleParameterEnvironment(current);
  for (const instance of path) {
    const cell = current.cells.find((candidate) => candidate.instance === instance);
    if (!cell) return null;
    current = (current.sourceFile && bySource.get(JSON.stringify([current.sourceFile, cell.type]))) || byName.get(cell.type);
    if (!current) return null;
    environment = createModuleParameterEnvironment(current, cell, environment);
  }
  return current === module || current.name === module.name ? environment : null;
}
