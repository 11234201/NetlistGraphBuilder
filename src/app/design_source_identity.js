import { formatMergedSourceLabel } from "../domains/netlist/design_merge.js";
import { buildModuleHierarchy } from "../domains/netlist/module_hierarchy.js";
import { recommendModulePair } from "../analysis/moduleCompare.js";
import { sampleNetlist } from "./sampleNetlist.js";
import { matchesArchivedOccurrence } from "./archived_occurrence.js";
import { sameCompareTarget } from "./compare_pair_scope.js";
export { legacyDesignSourcePayload as sourcePayloadForIdentity } from "../persistence/source_identity.js";

export function isBuiltInSample(file) {
  return file?.name === "built-in sample" && file.text === sampleNetlist;
}

export function snapshotModuleIdentity(module) {
  if (!module) return null;
  return {
    name: module.name,
    originalName: module.originalName || module.name,
    sourceFile: module.sourceFile || null,
    span: module.span || null
  };
}

export function findModuleByName(modules, name) {
  if (!name) return null;
  return modules?.find(module => module.name === name)
    || modules?.find(module => module.displayName === name) || null;
}

export function remapModule(modules, snapshot) {
  if (!snapshot) return null;
  const exact = modules.find((item) => item.name === snapshot.name);
  if (exact) return exact;
  const matchesName = item => (item.originalName || item.name) === snapshot.originalName;
  const matchesSource = item => matchesName(item) && (!snapshot.sourceFile || item.sourceFile === snapshot.sourceFile);
  // Appending preserves the preceding source texts and their declaration locations.
  const declaration = snapshot.span && modules.find(item => matchesSource(item)
    && item.span?.line === snapshot.span.line && item.span?.column === snapshot.span.column);
  return declaration || modules.find(matchesSource) || modules.find(matchesName) || null;
}

// An append can disambiguate both the root and the destination module.
// Revalidate the original instance chain against the new module library.
export function remapComparePair(previous, design, compare, left, right, replacedSide) {
  const resolve = (side, module) => {
    if (!module) throw new Error("Choose two different modules to compare");
    const context = compare.active && side !== replacedSide && compare.occurrenceContexts?.[side];
    if (!context?.occurrencePath?.length) return { moduleName: module.name, rootModuleName: module.name, occurrencePath: [] };
    const previousRoot = previous.modules.find(item => item.name === context.rootModuleName);
    const root = remapModule(design.modules, snapshotModuleIdentity(previousRoot));
    const target = { moduleName: module.name, rootModuleName: root?.name, occurrencePath: [...context.occurrencePath] };
    if (!root || !matchesArchivedOccurrence(design, target, module.name)) {
      throw new Error(`Compare ${side === "left" ? "A" : "B"} occurrence is unavailable after append`);
    }
    return target;
  };
  const pair = { left: resolve("left", left), right: resolve("right", right), retainWorkspace: compare.active && !replacedSide };
  if (sameCompareTarget(pair.left, pair.right)) throw new Error("Compare requires two distinct targets");
  return pair;
}

export function pickAddedCompareModule(addedModules, peerModule) {
  if (!Array.isArray(addedModules) || addedModules.length === 0) return null;
  if (addedModules.length === 1) return addedModules[0];
  if (peerModule) {
    const peerRaw = peerModule.originalName || peerModule.name;
    const sameRaw = addedModules.find((m) => (m.originalName || m.name) === peerRaw);
    if (sameRaw) return sameRaw;
    const paired = recommendModulePair([peerModule, ...addedModules], peerModule.name);
    if (paired && addedModules.includes(paired)) return paired;
  }
  const hierarchy = buildModuleHierarchy({ modules: addedModules });
  const rootName = hierarchy[0]?.moduleName;
  return addedModules.find((m) => m.name === rootName) || addedModules[0];
}

export function prepareDesignSources(state, source, label, restore, append, compareSide, preparedNetlist) {
  const saved = Array.isArray(restore?.sourceFiles) ? restore.sourceFiles : [];
  const hasServerFiles = saved.some(file => file && Object.hasOwn(file, "serverRef"));
  // Mixed archives must be validated as a unit. Never drop a missing file.
  const validRestoredFiles = hasServerFiles ? saved : saved.filter(entry => typeof entry?.text === "string");
  const restoreMulti = hasServerFiles || validRestoredFiles.length > 1;
  const existingFiles = state.sourceFiles?.length
    ? state.sourceFiles
    : (state.currentSource ? [{ name: state.currentSourceLabel || "Verilog", text: state.currentSource }] : []);
  const targeted = compareSide === "left" || compareSide === "right";
  const sample = existingFiles.length === 1 && isBuiltInSample(existingFiles[0]);
  const canAppend = Boolean(!restoreMulti && state.design && (targeted || append && !sample));
  const incoming = preparedNetlist ?? { name: label || "Verilog", text: source };
  const nextSourceFiles = restoreMulti
    ? hasServerFiles ? saved : validRestoredFiles.map(entry => ({ name: entry.name || "Verilog", text: entry.text }))
    : canAppend ? [...existingFiles, incoming] : [incoming];
  const effectiveLabel = nextSourceFiles.length > 1 ? formatMergedSourceLabel(nextSourceFiles) : nextSourceFiles[0]?.name || label;
  return { nextSourceFiles, restoreMulti, canAppend, effectiveLabel };
}
