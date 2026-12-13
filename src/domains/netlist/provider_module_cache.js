import { PROVIDER_LIMITS } from "../../contracts/data_provider.js";

const key = p => JSON.stringify([p.designId, p.revision, p.rootModuleName, p.moduleName, p.occurrencePath, p.includeLeafCells]);
const weight = module => module.cells.length + module.ports.length + module.nets.length + module.assigns.length +
  module.cells.reduce((count, cell) => count + cell.pins.length, 0);

// The current workspace owns its displayed graph independently. A large
// module that cannot fit in this cache can still be displayed once.
export function createProviderModuleCache({ maximumModules = 16, maximumObjects = PROVIDER_LIMITS.maxObjects } = {}) {
  for (const [value, limit] of [[maximumModules, 16], [maximumObjects, PROVIDER_LIMITS.maxObjects]])
    if (!Number.isSafeInteger(value) || value < 1 || value > limit) throw new RangeError("Invalid Provider module cache budget");
  const entries = new Map();
  let total = 0;
  function drop(id) {
    const item = entries.get(id);
    if (item) { entries.delete(id); total -= item.weight; }
  }
  return Object.freeze({
    get(params) {
      const id = key(params), item = entries.get(id);
      if (item) { entries.delete(id); entries.set(id, item); }
      return item?.module;
    },
    set(params, module, displayed) {
      if (!Object.isFrozen(module)) throw new TypeError("Only immutable provider modules can be cached");
      const size = weight(module), id = key(params);
      if (size > maximumObjects) return;
      drop(id);
      entries.set(id, { module, weight: size });
      total += size;
      for (const [candidate, item] of entries) {
        if (entries.size <= maximumModules && total <= maximumObjects) break;
        if (item.module !== displayed) drop(candidate);
      }
    },
    clear() { entries.clear(); total = 0; },
    stats: () => ({ modules: entries.size, objects: total })
  });
}
