// Measured on Node 24: equally long names with a common prefix can make
// native Map lookups scale with the number of keys starting at 16K code
// units. Only those names get private keys. Suffixes are a hint, never IDs.
export function isLongId(id) {
  return typeof id === 'string' && id.length >= 16384;
}

class LongKey {
  #id;
  constructor(id) { this.#id = id; }
  get id() { return this.#id; }

  // Avoid inspecting the prototype of an unrelated key on iteration.
  static unwrap(key) {
    return typeof key === 'object' && key !== null && #id in key ? key.#id : key;
  }
}

const suffixOf = id => id.slice(-64);

// Keep a single insertion order for ordinary keys and long names. Assign
// bit indices and the derived dummy/port/segment fields are near the end.
// Fall back to an exact string map for any ambiguous suffix.
export class IdMap {
  #entries = new Map();
  #suffixes;

  constructor(entries) {
    if (entries != null) for (const [id, value] of entries) this.set(id, value);
  }

  // Transfer ownership at the first long key. The caller must not retain
  // a reference to the short-only map or use a published phase snapshot.
  static takeShortMap(entries) {
    const map = new IdMap();
    map.#entries = entries;
    return map;
  }

  #key(id, create) {
    if (!isLongId(id)) return id;
    const suffix = suffixOf(id);
    const bucket = this.#suffixes?.get(suffix);
    if (bucket instanceof LongKey && bucket.id === id) return bucket;
    if (bucket instanceof Map) {
      const key = bucket.get(id);
      if (key) return key;
    }
    if (!create) return id;
    const key = new LongKey(id);
    this.#suffixes ??= new Map();
    if (!bucket) this.#suffixes.set(suffix, key);
    else if (bucket instanceof Map) bucket.set(id, key);
    else this.#suffixes.set(suffix, new Map([[bucket.id, bucket], [id, key]]));
    return key;
  }

  get size() { return this.#entries.size; }
  get(id) { return this.#entries.get(this.#key(id, false)); }
  has(id) { return this.#entries.has(this.#key(id, false)); }
  set(id, value) {
    this.#entries.set(this.#key(id, true), value);
    return this;
  }

  delete(id) {
    const key = this.#key(id, false);
    if (!this.#entries.delete(key)) return false;
    if (isLongId(id)) {
      const suffix = suffixOf(id);
      const bucket = this.#suffixes.get(suffix);
      this.#suffixes.delete(suffix);
      if (bucket instanceof Map) {
        bucket.delete(id);
        // A substring can retain the original large string. Re-key the
        // bucket with a slice of a surviving ID.
        const remaining = bucket.values().next().value;
        this.#suffixes.set(suffixOf(remaining.id), bucket.size === 1 ? remaining : bucket);
      }
    }
    return true;
  }

  clear() {
    this.#entries.clear();
    this.#suffixes = undefined;
  }

  *keys() {
    for (const key of this.#entries.keys()) yield LongKey.unwrap(key);
  }
  values() { return this.#entries.values(); }
  *entries() {
    for (const [key, value] of this.#entries) yield [LongKey.unwrap(key), value];
  }
  [Symbol.iterator]() { return this.entries(); }
}
