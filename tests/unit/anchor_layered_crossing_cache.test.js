import assert from 'node:assert/strict';
import test from 'node:test';
import {createCanonicalGraph} from '../../src/layout/anchor_layered/ir.js';
import {orientGraph} from '../../src/layout/anchor_layered/p1_orientation.js';
import {assignLayers} from '../../src/layout/anchor_layered/p2_layering.js';
import {buildProperGraph} from '../../src/layout/anchor_layered/proper_graph.js';
import {crossingContext,countCrossings,createSweepCrossingCounter} from '../../src/layout/anchor_layered/crossing_counter.js';
import {crossingContext as oldContext,countCrossings as oldCount} from '../reference/elk_native/crossing_counter_baseline.js';
import {loadPhaseOracles,inputFromSnapshot} from '../helpers/elk_phase_inputs.js';
const corpus=await loadPhaseOracles();

test('cached hyperedge topology preserves complete counter scores across pinned order permutations',()=>{
  for(const oracle of corpus){
    const graph=buildProperGraph(assignLayers(orientGraph(createCanonicalGraph(inputFromSnapshot(oracle.snapshots[0])))));
    const context=crossingContext(graph);
    const scoreSweep=createSweepCrossingCounter(graph,context);
    assert.deepEqual(context,oldContext(graph));
    for(let trial=0;trial<16;trial++){
      const layers=graph.layers.map(({nodeIds})=>{
        const offset=trial%Math.max(1,nodeIds.length),rotated=[...nodeIds.slice(offset),...nodeIds.slice(0,offset)];
        return trial%2?rotated.reverse():rotated;
      });
      const expected=oldCount(graph,layers,context);
      assert.equal(countCrossings(graph,layers,context),expected);
      assert.equal(scoreSweep(layers),expected);
    }
  }
});

function square(frozen=true){
  const nodes=['l0','l1','r0','r1'].map((id)=>({id,layer:id[0]==='l'?0:1,
    ports:[{id:`p${id}`,side:id[0]==='l'?'EAST':'WEST'}]}));
  const edge=(id,source,target)=>({id,sourceNodeId:source,targetNodeId:target,
    sourcePortId:`p${source}`,targetPortId:`p${target}`,segmentKind:'inter_layer'});
  const edges=[edge('e0','l0','r1'),edge('e1','l1','r0')].map((item)=>frozen?Object.freeze(item):item);
  return {nodes,edges,layers:[{nodeIds:['l0','l1']},{nodeIds:['r0','r1']}],edge};
}
test('sweep counters reset both sides of nested and overlapping shared-port groups',()=>{
  const graph=square(false);
  for(const [index,side] of ['l','r'].entries()) for(const suffix of [2,3,4]){
    const id=side+suffix;
    graph.nodes.push({id,layer:index,ports:[{id:'p'+id,side:index?'WEST':'EAST'}]});
    graph.layers[index].nodeIds.push(id);
  }
  // Two groups span multiple ports on both sides. A singleton sits inside
  // another interval and a duplicate connection must not extend an interval.
  graph.edges=[[0,0],[0,3],[4,3],[1,1],[2,2],[2,4],[3,4],[0,3]]
    .map(([source,target],index)=>graph.edge('e'+index,'l'+source,'r'+target));
  const context=crossingContext(graph,{cacheMutableQueries:false});
  const sweep=createSweepCrossingCounter(graph,context);
  const [left,right]=graph.layers.map(layer=>layer.nodeIds);
  const rotate=(ids,n)=>ids.slice(n).concat(ids.slice(0,n));
  assert.equal(sweep([left,right]),4);
  for(let i=0;i<left.length;i++)for(let j=0;j<right.length;j++){
    const layers=[rotate(left,i),rotate(right,j).reverse()];
    assert.equal(sweep(layers),oldCount(graph,layers,context));
  }
  assert.equal(sweep([left,right]),4);
});
test('crossing topology cache rebuilds for length, array identity and same-length member replacement',()=>{
  const graph=square(),context=crossingContext(graph);
  assert.equal(countCrossings(graph,undefined,context),1);
  context.boundaries[0].push(Object.freeze(graph.edge('join','l0','r0')));
  assert.equal(countCrossings(graph,undefined,context),0);
  assert.equal(countCrossings(graph,undefined,context),oldCount(graph,undefined,context));
  context.boundaries[0]=[...graph.edges];
  assert.equal(countCrossings(graph,undefined,context),1);
  const next=crossingContext(graph);
  next.boundaries[0][0]=Object.freeze(graph.edge('replace','l0','r0'));
  assert.equal(countCrossings(graph,undefined,next),0);
  assert.equal(countCrossings(graph,undefined,next),oldCount(graph,undefined,next));
});
test('mutable edge contexts retain uncached endpoint-update behavior',()=>{
  const graph=square(false),context=crossingContext(graph);
  assert.equal(countCrossings(graph,undefined,context),1);
  graph.edges[0].targetNodeId='r0';graph.edges[0].targetPortId='pr0';
  assert.equal(countCrossings(graph,undefined,context),0);
  assert.equal(countCrossings(graph,undefined,context),oldCount(graph,undefined,context));
});
test('frozen accessor records do not claim immutable endpoint topology',()=>{
  const graph=square();let target='r1';
  graph.edges[0]=Object.freeze({...graph.edges[0],get targetNodeId(){return target;},get targetPortId(){return `p${target}`;}});
  const context=crossingContext(graph);
  assert.equal(countCrossings(graph,undefined,context),1);
  target='r0';
  assert.equal(countCrossings(graph,undefined,context),0);
  assert.equal(countCrossings(graph,undefined,context),oldCount(graph,undefined,context));
});
