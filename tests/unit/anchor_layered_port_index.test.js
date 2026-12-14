import assert from 'node:assert/strict';
import test from 'node:test';
import { IdMap } from '../../src/layout/anchor_layered/id_map.js';
import { addPortSlot } from '../../src/layout/anchor_layered/port_index.js';

const suffix = 'z'.repeat(64);
const long = tag => tag.padStart(16_320, 'x') + suffix;

function compare(actual, expected) {
  assert.equal(actual.size, expected.size);
  assert.deepEqual([...actual.keys()], [...expected.keys()]);
  assert.deepEqual([...actual.values()], [...expected.values()]);
  assert.deepEqual([...actual.entries()], [...expected.entries()]);
  assert.deepEqual([...actual], [...expected]);
  for (const [key, value] of expected) {
    assert.ok(actual.has(key));
    assert.equal(actual.get(key), value);
  }
}

test('port indexes retain the native observer and promote only private long keys or a full page', () => {
  const observed = new Map(), short = new Map();
  for (const key of [suffix, long('a'), long('b'), 'end']) {
    assert.equal(addPortSlot(observed, key, key, false, 1), observed);
  }
  assert.deepEqual([...observed.keys()], [suffix, long('a'), long('b'), 'end']);

  assert.equal(addPortSlot(short, 'a', 1, true, 2), short);
  assert.equal(addPortSlot(short, 'b', 2, true, 2), short);
  assert.equal(addPortSlot(short, 'a', 3, true, 2), short);
  const paged = addPortSlot(short, long('a'), 4, true, 2);
  assert.notEqual(paged, short);
  compare(paged, new Map([['a', 3], ['b', 2], [long('a'), 4]]));

  let compact = addPortSlot(new Map(), suffix, 5);
  compact = addPortSlot(compact, long('a'), 6);
  assert.ok(compact instanceof IdMap);
  compare(compact, new Map([[suffix, 5], [long('a'), 6]]));
});

test('colliding suffixes, updates and key identity match a single Map across page boundaries', () => {
  const [a, b, c, d, e, missing] = [...'abcdef'].map(long);
  const opaque = new Proxy({}, { getPrototypeOf() { throw new Error('key inspected'); } });
  const ids = [suffix, a, b, c, d, e, 'short', undefined, null, NaN, -0, opaque];
  for (const width of [1, 2, 3, 5]) {
    const expected = new Map();
    let actual = new Map();
    for (const key of [...ids, ...ids.toReversed(), 0, c, suffix]) {
      const value = expected.has(key) ? { key } : undefined;
      expected.set(key, value);
      actual = addPortSlot(actual, key, value, true, width);
      compare(actual, expected);
    }
    assert.equal(actual.has(missing), false);
    assert.equal(actual.get(missing), undefined);
  }
});

test('port iterators see pending updates and newly appended pages in insertion order', () => {
  let table = new Map();
  const expected = new Map();
  const put = id => {
    const value = expected.size;
    expected.set(id, value);
    table = addPortSlot(table, id, value, true, 2);
  };
  for (const id of ['a', 'b', long('c')]) put(id);
  const keys = table.keys(), values = table.values(), entries = table.entries();
  assert.equal(keys.next().value, 'a');
  assert.equal(values.next().value, 0);
  assert.deepEqual(entries.next().value, ['a', 0]);
  for (const id of ['b', long('c'), long('d'), 'e']) put(id);
  assert.deepEqual([...keys], [...expected.keys()].slice(1));
  assert.deepEqual([...values], [...expected.values()].slice(1));
  assert.deepEqual([...entries], [...expected.entries()].slice(1));
});

test('port index rejects invalid widths or overflow without losing values or hiding original failures', () => {
  for (const width of [0, -1, 1.5, Infinity, NaN, 2 ** 23 + 1]) {
    const table = new Map();
    assert.throws(() => addPortSlot(table, 'x', 1, true, width), RangeError);
    assert.equal(table.size, 0);
  }
  const oversized = new Map([['a', 1], ['b', 2]]);
  assert.throws(() => addPortSlot(oversized, 'c', 3, true, 1), /Oversized first port index page/);
  assert.equal(oversized.size, 2);
  let full = new Map();
  for (let i = 0; i < 512; i++) full = addPortSlot(full, i, i, true, 1);
  assert.throws(() => addPortSlot(full, 512, 512, true, 1), {
    name: 'RangeError', code: 'layout.port-index-capacity', diagnostic: { portCount: 512, pages: 512 }
  });
  assert.equal(full.size, 512);
  assert.equal(full.has(512), false);
  for (const i of [0, 511]) {
    assert.equal(addPortSlot(full, i, -i, true, 1), full);
    assert.equal(full.get(i), -i);
  }
  const error = new Error('lookup failed', { cause: new Error('invalid port') });
  const first = new Map([['a', 1]]);
  first.has = () => { throw error; };
  assert.throws(() => addPortSlot(first, 'b', 2, true, 1), actual => actual === error);
  compare(addPortSlot(new Map(), 'ok', 0, true, 1), new Map([['ok', 0]]));
});
