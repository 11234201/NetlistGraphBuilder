import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {createInputDigest, inputDigest} from '../../src/layout/anchor_layered/input_digest.js';
import {inputDigest as baseline} from '../reference/elk_native/input_digest_baseline.js';

test('scalar SHA256 rounds preserve old digest and independent UTF8/block-boundary vectors',()=>{
  const messages=['','abc','cell:\\层次[7]\u0000net','模块/😀/\ud800/\udfff/\u0000/"\\',
    ...[1,55,56,57,63,64,65,119,120,127,128,129,1000,1024,65536].map((length)=>'a'.repeat(length))];
  for(const text of messages){
    const expected=`sha256:${createHash('sha256').update(text,'utf8').digest('hex')}`;
    assert.equal(baseline(text),expected);
    assert.equal(inputDigest(text),expected);
  }
});

function checkPieces(pieces) {
  const text = pieces.join('');
  const expected = 'sha256:' + createHash('sha256').update(text).digest('hex');
  const stream = createInputDigest();
  for (const piece of pieces) stream.update(piece);
  assert.equal(stream.bytes, Buffer.byteLength(text));
  assert.equal(stream.digest(), expected);
  assert.equal(stream.bytes, Buffer.byteLength(text));
  assert.equal(stream.digest(), expected);
  assert.equal(inputDigest(text), expected);
  assert.equal(baseline(text), expected);
}

test('all padding positions and partial UTF-8 scalars survive digest fragmentation', () => {
  for (let length = 0; length < 128; length++) {
    checkPieces(['a'.repeat(Math.floor(length / 2)), '', 'b'.repeat(Math.ceil(length / 2))]);
  }
  const text = 'a\ud800\ud800\udcff\udfff/网\\\"\u0000😀🛠\ud801';
  for (let i = 0; i <= text.length; i++) checkPieces([text.slice(0, i), '', text.slice(i)]);
  checkPieces(text.split(''));
  checkPieces(['\ud800', '', '\udfff', '\ud800', '\ud800', 'a', '\udfff', '\ud800']);
});

test('multi-block updates honor UTF-16 boundaries and short writes from encodeInto', () => {
  for (const length of [4092, 4093, 4094, 4095, 4096, 4097, 8191]) {
    checkPieces(['a'.repeat(length), '😀', '层次/逻辑🛠'.repeat(1000), '\ud800', '\udfff']);
    checkPieces(['a'.repeat(length) + '😀' + 'b'.repeat(130)]);
  }
  checkPieces(['模'.repeat(4095), '\ud800\ud800\udfff'.repeat(8192), '🛠'.repeat(4097)]);
  checkPieces(['a'.repeat(4095), ',', ']', '\ud800', '', '\udfff', '𐀀']);
  checkPieces(['\u0000'.repeat(4096), '\ud800']);
  checkPieces(['😀'.repeat(64)]);
  checkPieces(['层'.repeat(128)]);
});

test('a stream matches UTF-8 for all UTF-16 code units split at irregular offsets', () => {
  const text = Array.from({ length: 65536 }, (_, i) => String.fromCharCode(i)).join('');
  const pieces = [];
  for (let i = 0; i < text.length;) {
    const count = (i * 13 + 19) % 521 + 1;
    pieces.push(text.slice(i, i + count));
    i += count;
  }
  checkPieces(pieces);
});

test('interleaved streams keep independent state and expose the finalized UTF-8 length', () => {
  const left = createInputDigest(), right = createInputDigest();
  assert.equal(left.bytes, 0);
  left.update('a\ud83d').update('');
  assert.equal(left.bytes, 4);
  right.update('b\ud83d');
  assert.throws(() => left.update(null), TypeError);
  assert.equal(left.update('\ude00').bytes, 5);
  assert.equal(right.digest(), baseline('b\ud83d'));
  assert.equal(right.bytes, 4);
  assert.throws(() => right.update(''), /finalized/);
  assert.equal(left.digest(), baseline('a😀'));
  assert.equal(inputDigest(), baseline(''));
  assert.equal(inputDigest(null), baseline('null'));
});

// Explicit offline gate. Keep the 4.5 GiB stream out of the regular unit suite.
if (process.env.ANCHOR_LARGE_DIGEST === '1') {
  test('SHA-256 length crosses 32-bit bit and byte counts with constant input storage', t => {
    const piece = 'a'.repeat(1024 * 1024);
    for (const [boundary, tail] of [[2 ** 29, 55], [2 ** 32, 56]]) {
      const stream = createInputDigest(), reference = createHash('sha256');
      const start = performance.now();
      for (let i = 0; i < boundary; i += piece.length) stream.update(piece);
      assert.equal(stream.bytes, boundary);
      const suffix = piece.slice(0, tail);
      const actual = stream.update(suffix).digest();
      const ms = performance.now() - start;
      assert.equal(stream.bytes, boundary + tail);
      for (let i = 0; i < boundary; i += piece.length) reference.update(piece);
      assert.equal(actual, 'sha256:' + reference.update(suffix).digest('hex'));
      t.diagnostic(JSON.stringify({ bytes: stream.bytes, ms, peakRssKiB: process.resourceUsage().maxRSS }));
    }
  });
}
