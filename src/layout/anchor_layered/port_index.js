import { IdMap, isLongId } from './id_map.js';

// Use a power-of-two page below the measured single-Map limit. Sweep offsets
// include the terminal port count, so even the largest Uint32 topology needs
// at most 512 pages. Only tables beyond the first page probe multiple maps.
const PAGE_SIZE = 2 ** 23;
const MAX_PORTS = 0xffffffff;
const MAX_PAGES = Math.ceil(MAX_PORTS / PAGE_SIZE);

// Private append/update index. A changed ProperIndex prefix is rebuilt into
// a new table, never deleted from a published one. Contiguous pages preserve
// global insertion order without another array of every port ID.
class PortPages {
  #pages;
  #width;
  #size;

  constructor(first, width, id, value) {
    this.#pages = [first, new IdMap().set(id, value)];
    this.#width = width;
    this.#size = first.size + 1;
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
    if (before === this.#width || this.#size === MAX_PORTS) {
      if (tail.has(id)) {
        tail.set(id, value);
        return this;
      }
      if (this.#pages.length === MAX_PAGES || this.#size === MAX_PORTS) {
        const error = new RangeError('Port index capacity exceeded');
        error.code = 'layout.port-index-capacity';
        error.diagnostic = Object.freeze({ portCount: this.#size, pages: this.#pages.length });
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

// Start with a private new Map(), keep both options fixed, and retain the
// returned table. Observers keep their native Map. Tests may reduce the page
// width while retaining the same hard bound on the number of page probes.
export function addPortSlot(table, id, value, compact = true, pageSize = PAGE_SIZE) {
  if (!compact) return table.set(id, value);
  if (pageSize !== PAGE_SIZE && (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > PAGE_SIZE)) {
    throw new RangeError('Invalid port index page size');
  }
  if (table.size >= pageSize) {
    if (table instanceof PortPages) return table.set(id, value);
    if (table.size > pageSize) throw new RangeError('Oversized first port index page');
    if (!table.has(id)) return new PortPages(table, pageSize, id, value);
  }
  if (isLongId(id) && table instanceof Map) table = IdMap.takeShortMap(table);
  return table.set(id, value);
}
