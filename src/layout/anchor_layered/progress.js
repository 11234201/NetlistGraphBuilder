import { checkCancelled } from "./protocol.js";

const stages = [
  ["normalizing", "Normalizing"],
  ["orienting", "Orienting"],
  ["layering", "Layering"],
  ["ordering", "Ordering"],
  ["placement", "Placing nodes"],
  ["routing", "Routing"]
];

export function notifyLayoutProgress(observer, progress) {
  try {
    const pending = observer?.(progress);
    if (pending?.then) Promise.resolve(pending).catch(() => {});
  } catch {
    // Progress is observational. A failed sink cannot fail a layout or trigger fallback.
  }
}

// Each component runs all six stages. Throttle repeats per stage, otherwise
// thousands of isolated nodes would queue six messages per node in the UI.
export function createLayoutProgress(observer, componentCount, { signal, now = () => performance.now() } = {}) {
  if (typeof observer !== "function") return null;
  const lastSent = [];
  return (stage, index) => {
    checkCancelled(signal);
    const timestamp = now();
    if (timestamp - (lastSent[stage] ?? -Infinity) < 100) return;
    lastSent[stage] = timestamp;
    const [phase, label] = stages[stage];
    const componentIndex = index + 1;
    notifyLayoutProgress(observer, {
      phase: `layout.${phase}`, stage: `P${stage}`, componentIndex, componentCount,
      completed: index, total: componentCount,
      detail: componentCount > 1 ? `${label} · ${componentIndex} / ${componentCount} components` : label
    });
    checkCancelled(signal);
  };
}
