import assert from 'node:assert/strict';
import test from 'node:test';
import { optimizeRanks } from '../../src/layout/anchor_layered/network_simplex.js';
import { optimizeRanks as baseline } from '../reference/elk_native/p2_simplex_identity_baseline.js';
import { optimizeRanks as internedBaseline } from '../reference/elk_native/p2_simplex_interned_baseline.js';
import { optimizeRanks as cachedBaseline } from '../reference/elk_native/p2_simplex_cached_baseline.js';
import { optimizeRanks as indexedStateBaseline } from '../reference/elk_native/p2_simplex_indexed_state_baseline.js';

test('interned simplex identities retain full ranks, insertion order and pivot evidence',()=>{
  let seed=1947;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
  let pivotCount=0,exhaustedCount=0;
  for(let trial=0;trial<40;trial++){
    const count=trial%2?80:12,prefix=trial%3?'canonical/long-prefix/'.repeat(40):'';
    const ids=Array.from({length:count},(_,index)=>prefix+`n${index}"\\`);
    const edges=[];
    for(let source=0;source<count;source++)for(let target=source+1;target<count;target++){
      if(source===0||trial%4===0&&target===source+1||random()%100<8)edges.push({id:prefix+`edge${edges.length}`,
        sourceNodeId:ids[source],targetNodeId:ids[target],weight:(1+random()%5)*(trial%3?1:0.1),minimumLength:1+random()%3});
    }
    const options={thoroughness:trial%3+1,balanceLayers:trial%2===0},previousProfile=[2,0,1];
    const expected=baseline(ids,edges,options,previousProfile);
    assert.deepEqual(internedBaseline(ids,edges,options,previousProfile),expected);
    assert.deepEqual(cachedBaseline(ids,edges,options,previousProfile),expected);
    assert.deepEqual(indexedStateBaseline(ids,edges,options,previousProfile),expected);
    pivotCount+=expected.evidence.pivotCount;
    exhaustedCount+=Number(!expected.evidence.optimal);
    for(const result of [optimizeRanks(ids,edges,options,previousProfile),
      optimizeRanks([...ids].reverse(),[...edges].reverse(),options,previousProfile)]){
      assert.deepEqual(result,expected,`trial ${trial}`);
      assert.deepEqual([...result.ranks],[...expected.ranks],`rank insertion order ${trial}`);
    }
  }
  assert.ok(pivotCount>0,'differential corpus must exercise actual pivots');
  assert.ok(exhaustedCount>0,'differential corpus must exercise iteration exhaustion');
  const controller=new AbortController();controller.abort();
  assert.throws(()=>optimizeRanks(['a'],[],{thoroughness:1},{},{signal:controller.signal}),/cancelled/);
});

test('interned simplex preserves peeled trees and public failure diagnostics',()=>{
  const ids=Array.from({length:80},(_,index)=>`n${index}`);
  const edges=ids.slice(1).map((target,index)=>({id:`e${index}`,sourceNodeId:ids[0],
    targetNodeId:target,weight:0.5,minimumLength:1+index%3}));
  assert.deepEqual(optimizeRanks(ids,edges,{thoroughness:1,balanceLayers:true}),
    baseline(ids,edges,{thoroughness:1,balanceLayers:true}));
  const cycle=[{id:'ab',sourceNodeId:'a',targetNodeId:'b',weight:1,minimumLength:1},
    {id:'ba',sourceNodeId:'b',targetNodeId:'a',weight:1,minimumLength:1}];
  for(const componentEdges of [cycle,[]]){
    const capture=(run)=>{try{run(['a','b'],componentEdges,{thoroughness:1});}
      catch(error){return {name:error.name,message:error.message,diagnostic:error.diagnostic};}};
    assert.deepEqual(capture(optimizeRanks),capture(baseline));
  }
});

function arc(id, sourceNodeId, targetNodeId, weight = 1, minimumLength = 1) {
  return Object.freeze({ id, sourceNodeId, targetNodeId, weight, minimumLength });
}

function compareRebuild(ids, edges, options = { thoroughness: 1 }) {
  const profile = Object.freeze([1, 0, 3]);
  const expected = indexedStateBaseline(ids, edges, options, profile);
  for (const [nodes, links] of [[ids, edges], [ids.toReversed(), edges.toReversed()]]) {
    const actual = optimizeRanks(Object.freeze(nodes), Object.freeze(links), options, profile);
    assert.deepEqual(actual, expected);
    assert.deepEqual([...actual.ranks], [...expected.ranks]);
  }
  return expected.evidence;
}

test('simplex preserves cuts one ulp either side of the strict tolerance and signed zero after a pivot', () => {
  const epsilon = 1e-10, ulp = 2 ** -85; // spacing at 2e-10
  for (const delta of [-ulp, 0, ulp]) {
    const outgoing = 2 * epsilon + delta;
    const evidence = compareRebuild([...'abcd'], [
      arc('ab', 'a', 'b'), arc('bd', 'b', 'd', 1, 3),
      arc('in', 'a', 'c', epsilon), arc('out', 'c', 'd', outgoing)
    ]);
    assert.equal(evidence.pivotCount, delta > 0 ? 1 : 0);
    const cut = evidence.pivots[0] ?? evidence.cutValues.find(item => item.edgeId === 'in');
    assert.equal(cut.cutValue, epsilon - outgoing);
  }
  // The zero-shift exchange dc -> be reverses the parent of d. Its zero
  // divergence is then read against the direction of de.
  const evidence = compareRebuild([...'abcde'], [
    arc('0', 'a', 'b'), arc('1', 'b', 'c'), arc('2', 'd', 'c'),
    arc('3', 'd', 'e'), arc('4', 'b', 'e'), arc('5', 'a', 'd', 2)
  ]);
  assert.deepEqual(evidence.pivots, [{ leaveEdgeId: '2', enterEdgeId: '4', cutValue: -2, shift: 0 }]);
  assert.ok(Object.is(evidence.cutValues.find(item => item.edgeId === '3').cutValue, -0));
});

test('simplex retains postorder rounding when individual or accumulated weights exceed safe integers', () => {
  for (const weights of [[2 ** 53], [2 ** 52, 2 ** 52]]) {
    // The old b subtree rounds to 2^53. Applying only the change in c's
    // divergence would leave a cut of 1, whereas the new postorder gives 2.
    const evidence = compareRebuild([...'abcd'], [
      arc('ab', 'a', 'b', 2), arc('bd', 'b', 'd', 1, 3), arc('in', 'a', 'c'),
      ...weights.map((weight, i) => arc('out' + i, 'c', 'd', weight))
    ]);
    assert.equal(evidence.pivotCount, 1);
    assert.equal(evidence.cutValues.find(item => item.edgeId === 'ab').cutValue, 2);
  }
  // Four individually safe terms round -(2^54 + 6) to -(2^54 + 8).
  // The original final sum at b is -1. No edge goes back across this cut.
  const ids = [...'abcdefgh'], outer = '0/outer-edge';
  const edges = [arc(outer, 'a', 'b'), arc('c', 'b', 'c', 2), arc('d', 'b', 'd', 5),
    ...[...'efgh'].map(id => arc(id, 'b', id, 2 ** 52))];
  for (const run of [indexedStateBaseline, optimizeRanks]) {
    assert.throws(() => run(ids.toReversed(), edges.toReversed(), { thoroughness: 1 }), {
      code: 'negative-cut-without-entering-edge',
      diagnostic: { phase: 'p2', invariant: 'negative-cut-without-entering-edge', entityIds: [outer], detail: '' }
    });
  }
});

// Each block has exactly one improving exchange. Peeling removes a node
// and an edge inside each block's ordinal range before any exchanges.
function parallelBlocks(count) {
  let seed = 919;
  const random = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % n;
  };
  const ids = ['a'], edges = [];
  let zero = 0;
  for (let i = 0; i < count; i++) {
    const prefix = 'block/' + i + '/';
    const [b, c, d, leaf] = ['b', 'c', 'd', 'c/leaf'].map(id => prefix + id);
    const weight = 1 + random(11), tight = random(2) === 0;
    ids.push(b, c, d, leaf);
    edges.push(arc(prefix + '0', 'a', b, weight), arc(prefix + '1/leaf', c, leaf));
    if (tight) {
      zero++;
      edges.push(arc(prefix + '1', c, b, weight), arc(prefix + '2', c, d, weight));
    } else {
      edges.push(arc(prefix + '1', b, d, weight, 2 + random(5)), arc(prefix + '2', 'a', c, weight));
    }
    const parallel = 2 + random(5);
    for (let j = 0; j < parallel; j++) {
      edges.push(arc(prefix + '3/' + j, tight ? 'a' : c, d, weight + random(7)));
    }
  }
  return { ids, edges, zero };
}

test('simplex repeatedly chooses the first tied parallel edge with sparse ordinals in both input orders', () => {
  const { ids, edges, zero } = parallelBlocks(72);
  const evidence = compareRebuild(ids, edges, { thoroughness: 2, balanceLayers: true });
  assert.equal(evidence.peeledNodeIds.length, 72);
  assert.equal(evidence.pivotCount, 72);
  assert.ok(zero > 0 && zero < 72);
  assert.equal(evidence.zeroShiftCount, zero);
  assert.ok(evidence.pivots.every(pivot => pivot.enterEdgeId.endsWith('/3/0')));
});

test('a two-node cut can reroot a long alternating tight path', () => {
  const ids = Array.from({ length: 512 }, (_, i) => String(i).padStart(3, '0'));
  const edges = ids.slice(1).map((next, i) => i % 2
    ? arc(ids[i], next, ids[i]) : arc(ids[i], ids[i], next));
  edges.push(arc('chord', ids[0], ids.at(-1), 2));
  const result = compareRebuild(ids, edges);
  assert.deepEqual(result.pivots, [{ leaveEdgeId: '001', enterEdgeId: 'chord', cutValue: -1, shift: 0 }]);
  assert.equal(result.negativeCutCount, 0);
});

test('a negative tail shift restores both leaf orientations before profile balancing', () => {
  const leaves = Array.from({ length: 34 }, (_, i) => 'z' + i);
  const ids = [...'abcdfxugh', ...leaves];
  // Removing ub leaves three tail vertices c,d,u opposite a,b,g,h.
  const edges = [arc('0', 'a', 'b'), arc('1', 'c', 'b'), arc('2', 'c', 'd', 1, 3),
    arc('3', 'a', 'd', 8), arc('4', 'b', 'f', 1, 3), arc('5', 'x', 'c'),
    arc('6', 'c', 'u'), arc('7', 'u', 'b'), arc('8', 'b', 'g'), arc('9', 'g', 'h'),
    arc('a', 'b', 'h', 1, 2), ...leaves.map(id => arc(id, 'a', id))];
  const evidence = compareRebuild(ids, edges, { thoroughness: 1, balanceLayers: true });
  assert.equal(evidence.peeledNodeIds.length, 36);
  assert.deepEqual(evidence.pivots, [{ leaveEdgeId: '7', enterEdgeId: '3', cutValue: -6, shift: 1 }]);
  assert.deepEqual(evidence.balancing, [{ nodeId: 'u', from: 2, to: 3 }]);
  assert.equal(evidence.objectiveWeightedSpan, 60);
});

test('a peeled branch can make a core translation unsafe before normalization', () => {
  const leaves = Array.from({ length: 34 }, (_, i) => 'z' + i);
  const ids = [...'abcdfx', ...leaves];
  const edges = [arc('0', 'a', 'b'), arc('1', 'c', 'b'), arc('2', 'c', 'd', 1, 3),
    arc('3', 'a', 'd', 8), arc('4', 'b', 'f', 1, Number.MAX_SAFE_INTEGER - 1), arc('5', 'x', 'c'),
    ...leaves.map(id => arc(id, 'a', id))];
  const options = { thoroughness: 1, balanceLayers: false };
  const evidence = compareRebuild(ids, edges, options);
  assert.equal(evidence.peeledNodeIds.length, 36);
  assert.deepEqual(evidence.pivots, [{ leaveEdgeId: '1', enterEdgeId: '3', cutValue: -7, shift: 2 }]);
  // The old head shift rounds f to 2^53 before subtracting -1. Translating
  // only the core tail would restore f at MAX_SAFE_INTEGER and subtract -3.
  const { ranks } = optimizeRanks(ids, edges, options);
  assert.equal(ranks.get('f'), 2 ** 53);
  assert.equal(ranks.get('x'), 0);
});

test('simplex still checks cancellation between exchanges and before the final cut scan', () => {
  const { ids, edges } = parallelBlocks(16);
  function run(algorithm, cancelAt = Infinity) {
    let checks = 0;
    const signal = { get aborted() { return ++checks >= cancelAt; } };
    const execute = () => algorithm(ids, edges, { thoroughness: 2 }, [], { signal });
    if (cancelAt === Infinity) assert.equal(execute().evidence.pivotCount, 16);
    else assert.throws(execute, { name: 'AbortError', message: 'Layout cancelled' });
    return checks;
  }
  const last = run(indexedStateBaseline);
  for (const cancelAt of [last - 8, last]) assert.equal(run(optimizeRanks, cancelAt), cancelAt);
  assert.equal(run(optimizeRanks), last);
});
