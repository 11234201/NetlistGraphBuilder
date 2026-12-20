// A scan owns its candidate order until the entire query succeeds. Keep
// original row indexes, including when refining a previous category/query.
const syncRows = 2048;
const clockInterval = 128;
const sliceMs = 5;
const normalized = text => (text || "").trim().toLowerCase();

export function createListScan({ count, textAt, query, categories, category, base = null,
  changeCategory = false, previousQuery, order }) {
  const term = normalized(query), prefix = normalized(previousQuery);
  const words = textAt && term ? [...new Set(term.split(/\s+/))] : null;
  const buildCategory = changeCategory && category && categories?.values.some(([key]) => key === category);
  const nextBase = changeCategory ? (buildCategory ? [] : null) : base;
  const matches = words ? [] : nextBase;
  // Extending all-words substring search can only remove matches. Backspace
  // and category changes must start from the full eligible sequence.
  const candidates = changeCategory ? null : prefix && term.startsWith(prefix) ? order : base;
  const size = words || buildCategory ? (candidates?.length ?? count) : 0;
  let offset = 0;
  function advance(limit = size) {
    const end = Math.min(offset + limit, size);
    for (; offset < end; offset++) {
      const index = candidates?.[offset] ?? offset;
      if (buildCategory) {
        if (categories.valueAt(index) !== category) continue;
        nextBase.push(index);
      }
      if (words) {
        const text = String(textAt(index)).toLowerCase();
        if (words.every(word => text.includes(word))) matches.push(index);
      }
    }
    return offset === size;
  }
  return { matches, base: nextBase, advance, deferred: size > syncRows,
    get index() { return candidates?.[offset] ?? offset; } };
}

// Ordinary tasks give input and rendering a chance to run between batches.
const yieldToHost = () => globalThis.scheduler?.postTask?.(() => {}) || new Promise(resolve => setTimeout(resolve, 0));

export async function scanListInSlices(scan, current, yieldControl = yieldToHost, now = () => performance.now()) {
  while (current()) {
    // Defer even the first read so synchronous input bursts collapse to one scan.
    await yieldControl();
    if (!current()) return;
    const deadline = now() + sliceMs;
    do {
      if (scan.advance(clockInterval)) return;
    } while (now() < deadline && current());
  }
}
