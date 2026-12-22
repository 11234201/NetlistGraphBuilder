export { detectQuickInputKind, completeQuickInputHeader, isIncompleteInputHeader } from "../contracts/file_input.js";

// A failed classification could have been the main design. A known AIG
// cannot own Netlist attachments even when it fails to open.
export function batchNeedsNetlist(entries, fileCount) {
  return entries.length !== fileCount || entries.some(({ kind }) => kind === "netlist" || kind === "aig");
}

export function isNetlistAttachment(kind) {
  return kind === "timing" || kind === "golden";
}

export function getQuickInputPriority(kind) {
  if (kind === "liberty") return -1;
  if (kind === "netlist" || kind === "aig") return 0;
  if (kind === "timing" || kind === "level") return 1;
  if (kind === "golden") return 2;
  return 3;
}

export function sortQuickInputBatch(entries, priority = getQuickInputPriority) {
  const mixedDesigns = entries.some(entry => entry.kind === "netlist") && entries.some(entry => entry.kind === "aig");
  return entries.sort((left, right) => {
    // Finish all netlist attachments while that workspace is active.
    if (mixedDesigns && left.kind !== right.kind) {
      if (left.kind === "aig") return 1;
      if (right.kind === "aig") return -1;
    }
    return priority(left.kind) - priority(right.kind);
  });
}

// Resolve pairs before any design is changed. One pair needs no naming
// convention. With multiple graphs, exact filename stems disambiguate pairs.
export function planAigLevelBatch(entries) {
  const levelForAig = new Map();
  const attachedLevels = new Set();
  const levels = entries.filter(entry => entry.kind === "level");
  if (!levels.length) return { levelForAig, attachedLevels };
  const graphs = entries.filter(entry => entry.kind === "aig");
  const reject = (level, message) => {
    throw Object.assign(new Error(message), {
      code: "AMBIGUOUS_LEVEL_TARGET", fileName: level.name, entryIndex: entries.indexOf(level)
    });
  };
  if (!graphs.length) {
    if (levels.length > 1 || entries.some(entry => entry.kind !== "level")) {
      reject(levels[0], "Choose one Level file for the active AIG, or include its AIG design in this batch.");
    }
    return { levelForAig, attachedLevels };
  }
  const stem = name => name.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "");
  const byStem = new Map();
  for (const graph of graphs) {
    const key = stem(graph.name);
    byStem.set(key, byStem.has(key) ? null : graph);
  }
  const unmatched = [];
  for (const level of levels) {
    const graph = byStem.get(stem(level.name));
    if (!graph) { unmatched.push(level); continue; }
    if (levelForAig.has(graph)) reject(level, `Choose one Level file for ${graph.name}.`);
    levelForAig.set(graph, level);
    attachedLevels.add(level);
  }
  if (unmatched.length) {
    const available = graphs.filter(graph => !levelForAig.has(graph));
    if (unmatched.length !== 1 || available.length !== 1) {
      reject(unmatched[0], `Cannot pair ${unmatched[0].name}. Choose its AIG and Level file together, or use matching filenames.`);
    }
    levelForAig.set(available[0], unmatched[0]);
    attachedLevels.add(unmatched[0]);
  }
  return { levelForAig, attachedLevels };
}
