import { compareIds } from './protocol.js';

// An index is just an ordered ID sequence. It never contains a node, an
// endpoint or a previous validation result. A new phase may reuse each slot
// only after observing that ID at exactly the same position again.
function buildProperIndex(previous, count) {
  const slots = new Map();
  if (previous) for (const [id, ordinal] of previous) {
    if (ordinal === count) break;
    slots.set(id, ordinal);
  }
  return slots;
}

// A matching prefix needs only an array comparison. Looking up the same
// long ID in a Map for both the duplicate check and insertion is expensive.
const orderedKeys = new WeakMap();

export class ProperIndex {
  constructor(previous) {
    this.keys = orderedKeys.get(previous);
    this.slots = this.keys ? previous : buildProperIndex();
    this.count = 0;
  }

  has(id) {
    if (this.keys && this.count < this.keys.length && this.keys[this.count] === id) return false;
    const ordinal = this.slots.get(id);
    // A later old slot is not a duplicate in the current submission.
    return ordinal !== undefined && ordinal < this.count;
  }

  append(id) {
    if (this.keys && (this.count >= this.keys.length || this.keys[this.count] !== id)) {
      this.slots = buildProperIndex(this.slots, this.count);
      this.keys = undefined;
    }
    if (!this.keys) this.slots.set(id, this.count);
    this.count++;
  }

  finish() {
    // Drop a removed tail before looking up any references to these IDs.
    const slots = this.count === this.slots.size ? this.slots : buildProperIndex(this.slots, this.count);
    if (!orderedKeys.has(slots)) orderedKeys.set(slots, [...slots.keys()]);
    return slots;
  }
}

const sharedLineages = new WeakMap();

export function mergeDummyLineage(parts) {
  const members = new Set(parts.flat());
  const lineage = Object.freeze([...members].sort(compareIds));
  if (members.size > 1) sharedLineages.set(lineage, members);
  return lineage;
}

// Only the freshly allocated, immutable arrays above have a trusted index.
// In particular, a frozen external array can still have dynamic accessors.
export function hasDummyLineage(lineage, id) {
  return sharedLineages.get(lineage)?.has(id) ?? lineage.includes(id);
}
