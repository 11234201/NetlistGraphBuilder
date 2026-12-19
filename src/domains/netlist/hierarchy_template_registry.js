import { createModuleParameterEnvironment } from "../../netlist/parameter_occurrence.js";
import { buildHierarchyDetailPlan, compareNamed } from "./hierarchy_detail_plan.js";
import { createModuleConnectivityTemplate, getChildDetailedSignals } from "./hierarchy_template_builder.js";

const templateRegistries = new WeakMap();
const maximumCachedOccurrenceVariants = 1024;

/**
 * Builds immutable, local connectivity templates. Templates intentionally keep
 * parser objects out of the query result; a query only exposes canonical names
 * and occurrence paths.
 */
export function buildModuleConnectivityTemplates(design, options = {}) {
  const templates = new Map();
  const registry = { design, options: { ...options }, templates, variants: new Map() };
  templateRegistries.set(templates, registry);
  rebuildTemplateRegistry(registry);
  return templates;
}

export function getOccurrenceConnectivityTemplate(templates, rootModuleName, occurrencePath = []) {
  refreshTemplateRegistry(templates);
  return resolveOccurrenceContext(templates, rootModuleName, normalizeOccurrencePath(occurrencePath))?.template || null;
}

// Query readers share the template registry's occurrence elaboration and its
// parameter bindings. Inspect the registry once at the start of the query.
export function createHierarchyOccurrenceReader(templates, rootModuleName) {
  refreshTemplateRegistry(templates);
  // A query often reaches the same occurrence through different terminal
  // arrays. Intern by complete segments so escaped slashes remain literal.
  const root = {};
  return occurrencePath => {
    let slot = root;
    for (const segment of occurrencePath) {
      const children = slot.children ??= new Map();
      let next = children.get(segment);
      if (!next) children.set(segment, next = {});
      slot = next;
    }
    if (slot.context === undefined) slot.context = resolveOccurrenceContext(templates, rootModuleName, occurrencePath);
    return slot.context;
  };
}

function buildSameSourceModuleMap(modules) {
  const map = new Map();
  for (const module of modules) {
    if (!module?.sourceFile) continue;
    const rawName = module.originalName || module.name;
    map.set(`${module.sourceFile}::${rawName}`, module);
    map.set(`${module.sourceFile}::${module.name}`, module);
  }
  return map;
}

function rebuildTemplateRegistry(registry) {
  const modules = [...(registry.design?.modules || [])];
  registry.moduleArray = registry.design?.modules;
  registry.moduleByName = new Map(modules.map(module => [module.name, module]));
  registry.sameSourceMap = buildSameSourceModuleMap(modules);
  registry.detailPlan = buildHierarchyDetailPlan(modules, registry.moduleByName, registry.sameSourceMap);
  registry.defaults = new Map(); registry.variants.clear(); registry.templates.clear();
  registry.snapshots = new Map(modules.map(module => [module, moduleSnapshot(module)]));
  for (const module of modules.toSorted(compareNamed)) {
    const environment = createModuleParameterEnvironment(module);
    const template = createModuleConnectivityTemplate(module, registry.moduleByName,
      { ...registry.options, hierarchyDetailPlan: registry.detailPlan, parameterEnvironment: environment }, registry.sameSourceMap);
    registry.templates.set(module.name, template);
    registry.defaults.set(module.name, { module, environment, template });
  }
}

function moduleSnapshot(module) {
  return ["ports", "nets", "cells", "assigns", "unsupportedAssigns", "alwaysBlocks", "parameters"].flatMap(key => [module[key], module[key]?.length || 0]);
}

export function refreshTemplateRegistry(templates, options = {}) {
  const registry = templateRegistries.get(templates);
  if (!registry) return;
  let changed = registry.moduleArray !== registry.design?.modules || registry.snapshots.size !== (registry.design?.modules?.length || 0);
  for (const key of ["cellConfig", "cellLibrary", "graphOverrides", "builtinCellRecognition", "maximumMaterializedBits", "operatorProfiles"]) {
    if (Object.hasOwn(options, key) && options[key] !== registry.options[key]) { registry.options[key] = options[key]; changed = true; }
  }
  for (const module of registry.design?.modules || []) {
    const previous = registry.snapshots.get(module), current = moduleSnapshot(module);
    if (!previous || current.some((value, index) => value !== previous[index])) { changed = true; break; }
  }
  if (changed) rebuildTemplateRegistry(registry);
}

export function resolveOccurrenceContext(templates, rootModuleName, occurrencePath) {
  const registry = templateRegistries.get(templates);
  if (registry) {
    let entry = registry.defaults.get(rootModuleName);
    if (!entry) return null;
    const moduleAncestry = [rootModuleName], prefix = [rootModuleName];
    let occurrenceKey;
    for (const segment of occurrencePath) {
      prefix.push(segment);
      // Reuse the final variant key as the public occurrence identity.
      occurrenceKey = JSON.stringify(prefix);
      const cached = registry.variants.get(occurrenceKey);
      if (cached) {
        entry = cached;
        registry.variants.delete(occurrenceKey);
        registry.variants.set(occurrenceKey, cached);
      } else {
        const cells = (entry.module.cells || []).filter(cell => cell.instance === segment);
        if (cells.length !== 1) return null;
        const cell = cells[0], childName = entry.template.cellByInstance.get(segment)?.childModuleName;
        const module = registry.moduleByName.get(childName);
        if (!module) return null;
        const environment = createModuleParameterEnvironment(module, cell, entry.environment);
        const forceDetailedSignals = getChildDetailedSignals(entry.template, segment);
        const template = createModuleConnectivityTemplate(module, registry.moduleByName,
          { ...registry.options, hierarchyDetailPlan: registry.detailPlan, parameterEnvironment: environment, forceDetailedSignals }, registry.sameSourceMap);
        entry = { module, environment, template };
        if (registry.variants.size >= maximumCachedOccurrenceVariants) registry.variants.delete(registry.variants.keys().next().value);
        registry.variants.set(occurrenceKey, entry);
      }
      moduleAncestry.push(entry.module.name);
    }
    return { template: entry.template, moduleName: entry.module.name, occurrencePath: [...occurrencePath],
      occurrenceKey: occurrenceKey ?? JSON.stringify(prefix), moduleAncestry };
  }
  const rootTemplate = templates.get(rootModuleName);
  if (!rootTemplate) return null;
  let template = rootTemplate;
  const moduleAncestry = [rootModuleName];
  for (const segment of occurrencePath) {
    const cell = template.cellByInstance.get(segment);
    if (!cell?.childModuleName) return null;
    template = templates.get(cell.childModuleName);
    if (!template) return null;
    moduleAncestry.push(template.moduleName);
  }
  return {
    template,
    moduleName: template.moduleName,
    occurrencePath: [...occurrencePath],
    occurrenceKey: JSON.stringify([rootModuleName, ...occurrencePath]),
    moduleAncestry
  };
}

export function normalizeOccurrencePath(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return [];
  return value.filter((segment) => typeof segment === "string" && segment.length > 0);
}
