import { IdMap, isLongId } from './id_map.js';

// Proper nodes and segments are array entries, with an ordered key array
// of the same length. Sweep offsets also store the final port and segment
// counts in Uint32 slots. All three counts fit at most 2^32 - 1 entries.
// The measured page size bounds a lookup to 512 probes, normally one.
const PAGE_SIZE = 2 ** 23;
const MAX_SLOTS = 0xffffffff;
const MAX_PAGES = Math.ceil(MAX_SLOTS / PAGE_SIZE);

// Private append/update index. A changed ProperIndex prefix is rebuilt into
// a new table, never deleted from a published one. Contiguous pages preserve
// global insertion order without another array of IDs.
class SlotPages {
  #pages;
  #width;
  #size;
  #kind;

  constructor(first, width, id, value, kind) {
    this.#pages = [first, new IdMap().set(id, value)];
    this.#width = width;
    this.#size = first.size + 1;
    this.#kind = kind;
  }

  get size() { return this.#size; }

  get(id) {
    for (const page of this.#pages) {
      const value = page.get(id);
      if (value !== undefined) return value;
    }
  }

  has(id) {
    for (const page of this.#pages) if (page.has(id)) return true;
    return false;
  }

  set(id, value) {
    // An update stays in its original page, even for an undefined value.
    const last = this.#pages.length - 1;
    for (let i = 0; i < last; i++) {
      const page = this.#pages[i];
      if (page.has(id)) {
        page.set(id, value);
        return this;
      }
    }
    const tail = this.#pages[last], before = tail.size;
    if (before === this.#width || this.#size === MAX_SLOTS) {
      if (tail.has(id)) {
        tail.set(id, value);
        return this;
      }
      if (this.#pages.length === MAX_PAGES || this.#size === MAX_SLOTS) {
        const kind = this.#kind;
        const error = new RangeError(kind[0].toUpperCase() + kind.slice(1) + ' index capacity exceeded');
        error.code = 'layout.' + kind + '-index-capacity';
        error.diagnostic = Object.freeze({ [kind + 'Count']: this.#size, pages: this.#pages.length });
        throw error;
      }
      // Keep suffix hints and their exact collision maps local to this page.
      this.#pages.push(new IdMap().set(id, value));
      this.#size++;
    } else {
      tail.set(id, value);
      this.#size += tail.size - before;
    }
    return this;
  }

  *keys() { for (const page of this.#pages) yield* page.keys(); }
  *values() { for (const page of this.#pages) yield* page.values(); }
  *entries() { for (const page of this.#pages) yield* page.entries(); }
  [Symbol.iterator]() { return this.entries(); }
}

// Start with a private new Map(), keep the width fixed and retain the returned
// table. Tests may reduce the width without raising the page probe bound.
export function createSlotWriter(kind) {
  return function addSlot(table, id, value, pageSize = PAGE_SIZE) {
    if (pageSize !== PAGE_SIZE && (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > PAGE_SIZE)) {
      throw new RangeError('Invalid ' + kind + ' index page size');
    }
    if (table.size >= pageSize) {
      if (table instanceof SlotPages) return table.set(id, value);
      if (table.size > pageSize) throw new RangeError('Oversized first ' + kind + ' index page');
      if (!table.has(id)) return new SlotPages(table, pageSize, id, value, kind);
    }
    if (isLongId(id) && table instanceof Map) table = IdMap.takeShortMap(table);
    return table.set(id, value);
  };
}

const insertPort = createSlotWriter('port');

export function addPortSlot(table, id, value, compact = true, pageSize) {
  return compact ? insertPort(table, id, value, pageSize) : table.set(id, value);
}
