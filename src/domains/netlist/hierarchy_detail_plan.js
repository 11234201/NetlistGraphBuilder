import { createModuleConnectionResolver, getPinConnectionStructure } from "../../netlist/connection_resolver.js";
import { createModuleParameterEnvironment } from "../../netlist/parameter_occurrence.js";

export function prepareHierarchyResolvers(module, moduleByName, options, sameSourceMap, parameterEnvironment) {
  const plan = options.hierarchyDetailPlan || buildHierarchyDetailPlan([...new Set([module, ...moduleByName.values()])], moduleByName, sameSourceMap);
  const plannedDetail = new Set([...(plan.get(module) || plan.get(options.sourceModule) || []), ...(options.forceDetailedSignals || [])]);
  const useLogicalConstants = (options.operatorProfiles || options.cellConfig?.operatorProfiles)?.logicalConstants === true;
  const resolverOptions = { parameterEnvironment, maximumMaterializedBits: options.maximumMaterializedBits, useLogicalConstants };
  let resolver = createModuleConnectionResolver(module, { ...resolverOptions, forceDetailedSignals: plannedDetail });
  const childBindings = new Map(), parents = new Map(), detailSeeds = new Set(plannedDetail);
  const find = name => {
    if (!parents.has(name)) parents.set(name, name);
    let root = name;
    while (parents.get(root) !== root) root = parents.get(root);
    while (parents.get(name) !== name) { const next = parents.get(name); parents.set(name, root); name = next; }
    return root;
  };
  for (const cell of [...(module.cells || [])].toSorted(compareNamed)) {
    if (cell.expressionOperator) continue;
    const childModule = (module.sourceFile && sameSourceMap?.get(`${module.sourceFile}::${cell.type}`)) || moduleByName.get(cell.type);
    if (!childModule) continue;
    const environment = createModuleParameterEnvironment(childModule, cell, parameterEnvironment);
    const binding = { module: childModule, environment, ports: new Map((childModule.ports || []).map(port => [port.name, port])),
      resolver: createModuleConnectionResolver(childModule, { parameterEnvironment: environment, maximumMaterializedBits: options.maximumMaterializedBits,
        useLogicalConstants, forceDetailedSignals: plan.get(childModule) }),
      roots: new Set(), forceDetailedSignals: new Set(plan.get(childModule) || []) };
    let detail = false;
    for (const pin of cell.pins || []) {
      const formal = binding.ports.get(pin.pin);
      if (!formal) continue;
      const actualWidth = resolver.getPinWidth(pin), formalWidth = binding.resolver.getPortSequence(formal).width;
      if (!(actualWidth > 1 || formalWidth > 1)) continue;
      for (const root of sequenceRoots(resolver.getPinSequence(pin))) binding.roots.add(root);
      const actual = resolver.getPinEndpoints(pin), child = binding.resolver.getPortEndpoints(formal);
      detail ||= actual.length > 1 || child.length > 1 || actual.some(endpoint => endpoint.bitIndex !== undefined) || child.some(endpoint => endpoint.bitIndex !== undefined);
    }
    const roots = [...binding.roots].toSorted(compareValues);
    for (const root of roots) {
      const left = find(roots[0]), right = find(root);
      parents.set(left < right ? right : left, left < right ? left : right);
    }
    if (detail) for (const root of roots) detailSeeds.add(root);
    childBindings.set(cell, binding);
  }
  const detailedGroups = new Set([...detailSeeds].map(find)), forceDetailedSignals = new Set(detailSeeds);
  for (const root of parents.keys()) if (detailedGroups.has(find(root))) forceDetailedSignals.add(root);
  if (forceDetailedSignals.size) resolver = createModuleConnectionResolver(module, { ...resolverOptions, forceDetailedSignals });
  for (const [cell, binding] of childBindings) {
    if (![...binding.roots].some(root => forceDetailedSignals.has(root))) continue;
    for (const port of binding.module.ports || []) if (binding.resolver.getPortSequence(port).width > 1) binding.forceDetailedSignals.add(port.name);
    if (binding.forceDetailedSignals.size) binding.resolver = createModuleConnectionResolver(binding.module, {
      parameterEnvironment: binding.environment, maximumMaterializedBits: options.maximumMaterializedBits,
      useLogicalConstants, forceDetailedSignals: binding.forceDetailedSignals
    });
  }
  return { resolver, childBindings };
}

function sequenceRoots(sequence, roots = new Set(), depth = 0) {
  if (!sequence || depth > 128) return roots;
  if (sequence.kind === "reference") roots.add(sequence.rootName || sequence.name);
  if (sequence.items) for (const item of sequence.items) sequenceRoots(item, roots, depth + 1);
  if (sequence.item) sequenceRoots(sequence.item, roots, depth + 1);
  return roots;
}

// Projection demand flows through source module boundaries without expanding
// occurrences. Union/find over source signal roots handles deep/recursive
// hierarchies once; it is not a retry loop over instantiated graphs.
export function buildHierarchyDetailPlan(modules, moduleByName, sameSourceMap) {
  const parents = new Map(), seeds = new Set(), rootsByModule = new Map();
  const key = (module, root) => {
    if (!rootsByModule.has(module)) rootsByModule.set(module, new Set());
    rootsByModule.get(module).add(root);
    return JSON.stringify([module.name, root]);
  };
  const find = value => {
    if (!parents.has(value)) parents.set(value, value);
    let root = value;
    while (parents.get(root) !== root) root = parents.get(root);
    while (parents.get(value) !== value) { const next = parents.get(value); parents.set(value, root); value = next; }
    return root;
  };
  const join = values => {
    if (!values.length) return;
    for (const value of values) { const a = find(values[0]), b = find(value); parents.set(a < b ? b : a, a < b ? a : b); }
  };
  const read = (module, syntax, forced = false, depth = 0) => {
    const roots = new Set();
    if (!syntax || depth > 128) return roots;
    if (syntax.kind === "reference" && !syntax.literal) {
      const root = syntax.rootName || syntax.name;
      if (root) { const id = key(module, root); roots.add(id); if (forced || syntax.selector) seeds.add(id); }
    } else if (syntax.kind === "concat") {
      for (const item of syntax.items || []) for (const root of read(module, item, true, depth + 1)) roots.add(root);
    } else if (["group", "select", "repeat", "cast"].includes(syntax.kind)) {
      for (const root of read(module, syntax.item || syntax.value, forced || syntax.kind === "select" || syntax.kind === "repeat", depth + 1)) roots.add(root);
    } else if (syntax.kind === "unsupported" && syntax.expression) {
      for (const root of read(module, syntax.expression, forced, depth + 1)) roots.add(root);
    } else if (syntax.kind === "unary" || syntax.kind === "binary" || syntax.kind === "ternary") {
      const operands = syntax.kind === "unary" ? [syntax.value] : syntax.kind === "binary" ? [syntax.left, syntax.right]
        : [syntax.condition, syntax.thenValue, syntax.elseValue];
      for (const operand of operands) for (const root of read(module, operand, forced, depth + 1)) roots.add(root);
    }
    return roots;
  };
  for (const module of modules) {
    for (const port of module.ports || []) key(module, port.name);
    for (const assign of module.assigns || []) join([...read(module, assign.lhsConnection || { kind: "reference", name: assign.lhs }),
      ...read(module, assign.rhsConnection || { kind: "reference", name: assign.rhs, literal: assign.rhsKind === "literal" })]);
    for (const assign of module.unsupportedAssigns || []) {
      read(module, assign.lhsConnection); read(module, assign.rhsConnection);
    }
    for (const cell of module.cells || []) {
      const child = (module.sourceFile && sameSourceMap?.get(`${module.sourceFile}::${cell.type}`)) || moduleByName.get(cell.type);
      const ports = new Set((child?.ports || []).map(port => port.name));
      for (const pin of cell.pins || []) {
        const actual = [...read(module, getPinConnectionStructure(pin))];
        if (child && ports.has(pin.pin)) join([...actual, key(child, pin.pin)]);
      }
    }
  }
  const detailed = new Set([...seeds].map(find)), plan = new Map();
  for (const [module, roots] of rootsByModule) plan.set(module, new Set([...roots].filter(root => detailed.has(find(key(module, root))))));
  return plan;
}

export function compareNamed(left, right) {
  return compareValues(left?.name || left?.instance, right?.name || right?.instance);
}

export function compareValues(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
