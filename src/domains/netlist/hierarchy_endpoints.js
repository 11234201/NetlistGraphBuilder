import { crossHierarchyEndpointKey, SHOW_PATH_POLICY } from "../../contracts/show_path.js";
import { createModuleHierarchyLookup, DEFAULT_MODULE_HIERARCHY_LIMITS } from "./module_hierarchy.js";

export function hierarchyEndpointLabel(root, path, localId, terminalId) {
  return [root, ...path, localId, terminalId].filter(part => part != null).join("/");
}

export function hierarchyEndpointOwner(root, path) {
  return [root, ...path].map(part => part.includes("/") ? JSON.stringify(part) : part).join("/");
}

// A qualified path can name an occurrence outside the initial Navigator tree.
// Compare complete prefixes, since a slash can also be part of an escaped name.
export function createHierarchyEndpoints(design) {
  let lookup, modules, count;
  return function* entries(root, { exact, term, coverage = {} } = {}) {
    if (!lookup || modules !== design.modules || count !== modules?.length) {
      modules = design.modules;
      count = modules?.length;
      lookup = createModuleHierarchyLookup(modules || []);
    }
    const start = lookup.root(root);
    if (!start || exact && !exact.startsWith(root + "/")) return;
    const prefix = term?.trim().toLowerCase().split(/\s+/, 1)[0];
    const rooted = prefix?.startsWith(root.toLowerCase() + "/");
    const { maximumNodes, maximumDepth } = DEFAULT_MODULE_HIERARCHY_LIMITS;
    const { maximumObjects } = SHOW_PATH_POLICY;
    let occurrences = 0, examined = 0, stopped = false;
    const ancestors = new Set();
    // Direction is optional metadata. A single pin may refer to a huge child
    // interface even if that child is never visited by this bounded walk.
    const directions = new Map();
    let directionBudget = maximumObjects;
    function portDirection(module, name) {
      const ports = module?.ports;
      if (!ports?.length) return;
      if (!directions.has(ports)) {
        if (ports.length > directionBudget) return;
        directionBudget -= ports.length;
        const byName = new Map();
        for (const port of ports) byName.set(port.name, port.direction);
        directions.set(ports, byName);
      }
      return directions.get(ports).get(name);
    }
    function limit(reason, value) {
      Object.assign(coverage, { reason, limit: value, occurrences, examined });
      stopped = true;
    }
    function* visit(module, path, parent) {
      if (occurrences === maximumNodes) return limit("instances", maximumNodes);
      if (path.length > maximumDepth) return limit("depth", maximumDepth);
      occurrences++;
      const owner = hierarchyEndpointOwner(root, path);
      function entry(kind, localId, terminalId, direction) {
        const label = hierarchyEndpointLabel(root, path, localId, terminalId);
        const key = crossHierarchyEndpointKey({ unitId: module.name, occurrencePath: path, kind, localId, terminalId });
        return { kind: terminalId ? "pin" : kind, label, key, owner, direction };
      }
      for (const [kind, declarations] of [["port", module.ports], ["net", module.nets]]) {
        for (const declaration of declarations || []) {
          if (examined === maximumObjects) return limit("objects", maximumObjects);
          examined++;
          if (!exact || exact === parent + declaration.name) yield entry(kind, declaration.name, null,
            declaration.direction || portDirection(module, declaration.name));
        }
      }
      for (const cell of module.cells || []) {
        if (examined === maximumObjects) return limit("objects", maximumObjects);
        examined++;
        if (!exact || exact === parent + cell.instance) yield entry("cell", cell.instance);
        if (exact && !exact.startsWith(parent + cell.instance + "/")) continue;
        const child = lookup.child(module, cell);
        for (const pin of cell.pins || []) {
          if (!pin.pin) continue;
          if (examined === maximumObjects) return limit("objects", maximumObjects);
          examined++;
          if (!exact || exact === parent + cell.instance + "/" + pin.pin) yield entry("cell", cell.instance, pin.pin,
            pin.direction || portDirection(child, pin.pin) || "unknown");
        }
      }
      // As in the Navigator, include one occurrence of a recursive definition.
      if (ancestors.has(module)) return;
      ancestors.add(module);
      for (const cell of module.cells || []) {
        const childPrefix = parent + cell.instance + "/";
        if (exact && !exact.startsWith(childPrefix)) continue;
        if (rooted && !prefix.startsWith(childPrefix.toLowerCase()) && !childPrefix.toLowerCase().startsWith(prefix)) continue;
        const child = lookup.child(module, cell);
        if (child) yield* visit(child, [...path, cell.instance], childPrefix);
        if (stopped) return;
      }
      ancestors.delete(module);
    }
    yield* visit(start, [], root + "/");
  };
}
