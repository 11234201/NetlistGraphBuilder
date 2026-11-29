import test from 'node:test';
import assert from 'node:assert/strict';
import { alignedCorridorSections } from '../../tools/research/aig_fast_layout/core_dot_straight_sections.mjs';

const point=(x,y)=>({x,y});
test('aligned sections use exact four-node virtual runs with two interior anchors',()=>{
  const nodes=Array.from({length:6},(_,i)=>({x:i===0?20:i===5?80:50,y:600-100*i,dummy:i>0&&i<5}));
  const chain=nodes.map((_,i)=>i),corridor={start:point(20,600),tip:point(80,100),
    gates:nodes.map(n=>({y:n.y,left:0,right:100,reserve:true}))};
  const before=JSON.stringify({nodes,chain,corridor});let work=0;
  const result=alignedCorridorSections(nodes,chain,corridor,8,(n=1)=>{work+=n;});
  assert.equal(result.length,3);assert.deepEqual(result[1].points,[point(50,400),point(50,300)]);
  assert.equal(result[1].straight,true);assert.deepEqual(result[0].endTangent,point(0,-1));
  assert.deepEqual(result[2].startTangent,point(0,-1));assert.deepEqual(result[0].points[0],corridor.start);
  assert.deepEqual(result[2].points.at(-1),corridor.tip);assert.ok(work<100);
  assert.equal(JSON.stringify({nodes,chain,corridor}),before);
  const unequal=structuredClone(nodes);unequal[2].x+=.00001;
  assert.equal(alignedCorridorSections(unequal,chain,corridor,8,()=>{}),null,'Close x is not equal x');
  const normal=structuredClone(nodes);normal[2].dummy=false;
  assert.equal(alignedCorridorSections(normal,chain,corridor,8,()=>{}),null,'A real node terminates the aligned chain');
  const original=new Error('hard section limit',{cause:new Error('root cause')});
  assert.throws(()=>alignedCorridorSections(nodes,chain,corridor,8,()=>{throw original;}),error=>error===original);
});
