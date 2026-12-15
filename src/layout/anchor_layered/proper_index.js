import { compareIds } from './protocol.js';
import { IdMap, isLongId } from './id_map.js';
import { createSlotWriter } from './port_index.js';

// Expanded nodes and segments can outgrow the input edge count. Logical
// edge IDs retain the original single-table insertion policy.
export const addNodeSlot = createSlotWriter('node');
export const addSegmentSlot = createSlotWriter('segment');

function addSlot(slots, id, ordinal) {
  if (isLongId(id) && slots instanceof Map) slots = IdMap.takeShortMap(slots);
  return slots.set(id, ordinal);
}

// An index is just an ordered ID sequence. It never contains a node, an
// endpoint or a previous validation result. A new phase may reuse each slot
// only after observing that ID at exactly the same position again.
function buildProperIndex(previous, count, add) {
  let slots = new Map();
  for (const [id, ordinal] of previous) {
    if (ordinal === count) break;
    slots = add(slots, id, ordinal);
  }
  return slots;
}

// A matching prefix needs only an array comparison. Looking up the same
// long ID in a Map for both the duplicate check and insertion is expensive.
const orderedKeys = new WeakMap();

function snapshotKeys(slots) {
  if (slots instanceof Map) return [...slots.keys()];
  // Spreading a multi-page iterator grows several transient backing stores.
  const keys = new Array(slots.size);
  let i = 0;
  for (const id of slots.keys()) keys[i++] = id;
  return keys;
}

export class ProperIndex {
  #add;

  constructor(previous, add = addSlot) {
    // Both prefix detachment and new entries use the same insertion policy.
    // Expanded port counts can exceed both the node and segment counts.
    this.#add = add;
    this.keys = orderedKeys.get(previous);
    this.slots = this.keys ? previous : new Map();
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
      this.slots = buildProperIndex(this.slots, this.count, this.#add);
      this.keys = undefined;
    }
    if (!this.keys) this.slots = this.#add(this.slots, id, this.count);
    this.count++;
  }

  finish() {
    // Drop a removed tail before looking up any references to these IDs.
    const slots = this.count === this.slots.size ? this.slots : buildProperIndex(this.slots, this.count, this.#add);
    if (!orderedKeys.has(slots)) orderedKeys.set(slots, snapshotKeys(slots));
    // Any later append must detach before converting a published short map.
    if (slots === this.slots) this.keys = orderedKeys.get(slots);
    return slots;
  }
}

const sharedLineages = new WeakMap();

export function mergeDummyLineage(parts) {
  const ids = parts.flat();
  if (ids.length === 1 && typeof ids[0] === 'string') return Object.freeze(ids);
  const members = ids.some(isLongId) ? new IdMap() : new Set(ids);
  if (members instanceof IdMap) for (const id of ids) members.set(id, true);
  const lineage = Object.freeze([...members.keys()].sort(compareIds));
  if (members.size > 1) sharedLineages.set(lineage, members);
  return lineage;
}

// Only the freshly allocated, immutable arrays above have a trusted index.
// In particular, a frozen external array can still have dynamic accessors.
export function hasDummyLineage(lineage, id) {
  return sharedLineages.get(lineage)?.has(id) ?? lineage.includes(id);
}
