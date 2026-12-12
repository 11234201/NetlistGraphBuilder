import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { loadPhaseOracles } from '../helpers/elk_phase_inputs.js';
import { removeRegularCycles } from '../../src/layout/anchor_layered/routing_cycles.js';
import { referenceFeedback } from '../reference/elk_native/p5_feedback_reference.js';
import { splitCriticalCycles } from '../../src/layout/anchor_layered/routing_split.js';
import { assignBoundarySlots,assignRoutingSlots } from '../../src/layout/anchor_layered/routing_slots.js';
const corpus=await loadPhaseOracles();
const probe=JSON.parse(await readFile(new URL('../fixtures/elk_parity/oracles/p5_critical_split_001.elk.json',import.meta.url),'utf8'));

test('elk_native slots match all pinned acyclic boundary graphs including rightward compaction',()=>{
  for(const oracle of corpus) {
    const events=oracle.snapshots.find((snapshot)=>snapshot.boundary==='p5').phaseData.events;
    for(const event of events.filter((event)=>event.stage==='acyclic')) {
      const result=assignRoutingSlots(event.segments,event.dependencies);
      const expected=events.find((entry)=>entry.stage==='slotted'&&entry.sourceLayerIndex===event.sourceLayerIndex);
      for(const segment of expected.segments)assert.equal(result.slots.get(segment.id),segment.routingSlot,
        `${oracle.fixture.caseId}/${event.sourceLayerIndex}/${segment.id}`);
    }
  }
});

test('elk_native critical cycle splitter matches pinned exact probe split/dependencies',()=>{
  const initial=probe.events.find((event)=>event.stage==='critical-dependencies');
  const result=splitCriticalCycles(initial.segments,initial.dependencies,initial.criticalThreshold,initial.edgeSpacing);
  assert.deepEqual(result.decisions,probe.events.filter((event)=>event.event==='dependency-decision')
    .map(({action,dependency})=>({action,dependency})));
  const expectedSplit=probe.events.find((event)=>event.event==='segment-split');
  assert.equal(result.splits[0].segment,expectedSplit.segment);assert.equal(result.splits[0].position,expectedSplit.position);
  const expected=probe.events.find((event)=>event.stage==='after-split');
  const normalize=(id)=>id.startsWith('split:')?'segment:2':id;
  const dependencies=result.dependencies.map((edge)=>({...edge,source:normalize(edge.source),target:normalize(edge.target)}));
  assert.deepEqual(dependencies.map((edge)=>JSON.stringify(edge)).sort(),expected.dependencies.map((edge)=>JSON.stringify(edge)).sort());
  for(const segment of result.segments) {
    const match=expected.segments.find((entry)=>entry.id===normalize(segment.id));
    assert.deepEqual(segment.incoming,match.incoming);assert.deepEqual(segment.outgoing,match.outgoing);
  }
  assignRoutingSlots(result.segments,result.dependencies);
});

test('elk_native regular feedback preserves critical arcs and terminates deterministically',()=>{
  const segments=['a','b','c','d'].map((id)=>({id,incoming:[0],outgoing:[10]}));
  const dependencies=[{source:'a',target:'b',type:'CRITICAL',weight:1},
    {source:'b',target:'c',type:'REGULAR',weight:3},{source:'c',target:'a',type:'REGULAR',weight:1},
    {source:'c',target:'d',type:'REGULAR',weight:0},{source:'d',target:'c',type:'REGULAR',weight:0}];
  const result=removeRegularCycles(segments,dependencies);
  assert.deepEqual(result,removeRegularCycles([...segments].reverse(),[...dependencies].reverse()));
  assert.ok(result.dependencies.some((edge)=>edge.source==='a'&&edge.target==='b'&&edge.type==='CRITICAL'));
  // Weighted Eades may discard an acyclic zero-weight preference; topological
  // numbering, not a second heuristic run, is the authoritative DAG proof.
  const slots=assignRoutingSlots(segments,result.dependencies).slots;
  for(const edge of result.dependencies)assert.ok(slots.get(edge.target)>slots.get(edge.source));
});

test('P5 slot adjacency preserves parallel arcs, queue order and rightward compaction',()=>{
  const segments=[...'fdbeac'].map((id)=>({id,incoming:id==='a'?[0]:[]}));
  const dependencies=['ae','ad','ab','bc','cf','df','ab'].map(([source,target])=>({source,target,type:'REGULAR',weight:1}));
  const expected={topologicalOrder:[...'abdecf'],rightwardOrder:[...'efcdb'],
    slots:new Map([['a',0],['b',1],['c',2],['d',1],['e',3],['f',3]])};
  for(const arcs of [dependencies,[...dependencies].reverse()]){
    const direct=assignRoutingSlots(segments,arcs);
    assert.deepEqual(direct,expected);
    assert.deepEqual([...direct.slots.keys()],segments.map(({id})=>id));
    const {acyclic,...actual}=assignBoundarySlots(segments,arcs,{observe:false});
    assert.deepEqual(actual,expected);
    assert.deepEqual(acyclic.dependencies,[]);
  }
});

test('P5 observed and direct slot graphs agree with independently oriented dense weighted dependencies',()=>{
  const ids=['a','a"','a\\','a\n','a\u0000','a,','a]','中','10','2'].map((name)=>'shared/'.repeat(40)+name);
  const segments=ids.map((id,index)=>({id,incoming:index%3===0?[0]:[]}));
  const compare=(a,b)=>a<b?-1:a>b?1:0;
  for(let trial=0;trial<16;trial++){
    const dependencies=[];
    for(let i=0;i<ids.length;i++)for(let j=0;j<ids.length;j++){
      if(i===j||(i+j+trial)%4===0)continue;
      dependencies.push({source:ids[i],target:ids[j],weight:(i*i+3*j+trial)%5,type:'REGULAR'});
    }
    const before=structuredClone({segments,dependencies});
    const {order,feedback}=referenceFeedback(segments,dependencies);
    const selected=new Set(feedback);
    const oriented=dependencies.filter((edge)=>!selected.has(edge)||edge.weight>0)
      .map((edge)=>selected.has(edge)?{...edge,source:edge.target,target:edge.source}:edge)
      .sort((a,b)=>compare(a.source,b.source)||compare(a.target,b.target)||a.weight-b.weight);
    const decisions=feedback.map((dependency)=>({action:dependency.weight?'reverse':'remove',dependency}));
    const expected=assignRoutingSlots(segments,oriented);
    for(const arcs of [dependencies,[...dependencies].reverse()]){
      for(const observe of [true,false]){
        const {acyclic,...actual}=assignBoundarySlots(segments,arcs,{observe});
        assert.deepEqual(actual,expected);
        assert.deepEqual(acyclic,{order,dependencies:observe?oriented:[],decisions:observe?decisions:[]});
      }
      assert.deepEqual(removeRegularCycles(segments,arcs,{observe:false}),{order,dependencies:oriented,decisions:[]});
    }
    assert.deepEqual({segments,dependencies},before);
  }
});

test('P5 direct slot computation propagates cancellation and structured phase errors',()=>{
  const segments=['a','b'].map((id)=>({id,incoming:[0]}));
  const arc=(source,target)=>({source,target,type:'CRITICAL',weight:1});
  const failure=(code)=>(error)=>error.code===code&&error.diagnostic.phase==='p5'&&error.diagnostic.invariant===code;
  for(const assign of [assignRoutingSlots,assignBoundarySlots]){
    const signal=AbortSignal.abort();
    assert.throws(()=>assign([],[],{signal}),{name:'AbortError'});
    assert.throws(()=>assign(segments,[arc('a','b'),arc('b','a')],{signal}),{name:'AbortError'});
  }
  for(const observe of [true,false]){
    const run=(dependencies,signal)=>assignBoundarySlots(segments,dependencies,{observe,signal});
    assert.throws(()=>run([arc('a','c')]),failure('missing-dependency-segment'));
    assert.throws(()=>run([arc('a','b'),arc('b','a')]),failure('unresolved-critical-cycle'));
    assert.throws(()=>run([arc('a','a')]),failure('cyclic-slot-constraints'));
    assert.throws(()=>run([],AbortSignal.abort()),{name:'AbortError'});
  }
});
