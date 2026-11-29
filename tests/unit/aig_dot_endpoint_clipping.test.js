import test from 'node:test';
import assert from 'node:assert/strict';
import { clipDotSplineEndpoints } from '../../tools/research/aig_fast_layout/core_dot_endpoint_clipping.mjs';
import { trimDotSplineArrow } from '../../tools/research/aig_fast_layout/core_dot_spline_routing.mjs';
import { EPSILON, pointInsideShape, segmentInsideShape, triangleInsideShape } from '../../tools/research/aig_fast_layout/core_curve_geometry.mjs';
const p=(x,y)=>({x,y});
const ellipse=(x,y)=>({type:'ellipse',cx:x,cy:y,rx:10,ry:10});
test('center-port clipping keeps the exact straight locus, incident boundaries, and original inputs',()=>{
 const c={start:p(50,150),first:p(50,150),second:p(50,20),end:p(50,20)},before=JSON.stringify(c);
 const route=clipDotSplineEndpoints([c],ellipse(50,150),ellipse(50,20),.001,()=>{});
 assert.ok(route);assert.equal(route.length,1);
 assert.ok(Math.abs(route[0].start.y-139.999)<1e-7);
 assert.ok(Math.abs(route[0].end.y-30)<1e-7);
 for(const v of Object.values(route[0]))assert.equal(v.x,50);
 assert.equal(JSON.stringify(c),before);
});
test('ellipse and polygon clipping retain curved loci and propagate hard errors without partial output',()=>{
 const c={start:p(50,150),first:p(80,140),second:p(90,60),end:p(90,20)};
 const shape={type:'polygon',points:[p(80,10),p(100,10),p(100,30),p(80,30)]};
 const route=clipDotSplineEndpoints([c],ellipse(50,150),shape,.001,()=>{});assert.ok(route);
 assert.ok(Math.hypot(route[0].start.x-50,route[0].start.y-150)>10);
 assert.ok(Math.abs(route.at(-1).end.y-30)<1e-7);
 assert.equal(clipDotSplineEndpoints([c],ellipse(300,300),shape,.001,()=>{}),null);
 const original=new Error('clip budget');
 assert.throws(()=>clipDotSplineEndpoints([c],ellipse(50,150),shape,.001,()=>{throw original;}),e=>e===original);
});
test('large-coordinate shallow ellipse entry clips the true boundary and certifies both arrow windings',()=>{
 const source=p(27279.83,220.96),join=p(22938.435776324397,155.96000000000004);
 const tail={start:join,first:p(22919.9757322357,151.76143469321465),second:p(22899.83,137.96000000000004),end:p(22899.83,137.96000000000004)};
 const curves=[{start:source,first:source,second:join,end:join},tail];
 const target={type:'ellipse',cx:22899.65,cy:137.96000000000004,rx:27,ry:18};
 const before=JSON.stringify(curves),charge=()=>{};
 const clipped=clipDotSplineEndpoints(curves,ellipse(source.x,source.y),target,.001,charge);
 assert.ok(clipped);assert.equal(clipped.length,2);
 const tip=clipped.at(-1).end,norm=((tip.x-target.cx)/target.rx)**2+((tip.y-target.cy)/target.ry)**2;
 assert.ok(norm>=1,`tip must be outside the mathematical ellipse, got ${norm}`);
 assert.ok(norm-1<1e-11);
 const trimmed=trimDotSplineArrow(clipped,6.5,charge,true);assert.ok(trimmed);
 const normal=p(-trimmed.direction.y,trimmed.direction.x),base=trimmed.base;
 const arrow=[tip,p(base.x+normal.x*3.25,base.y+normal.y*3.25),p(base.x-normal.x*3.25,base.y-normal.y*3.25)];
 assert.equal(triangleInsideShape(arrow,target,charge),false);
 assert.equal(triangleInsideShape([...arrow].reverse(),target,charge),false);
 for(const wing of arrow.slice(1)){
  assert.equal(segmentInsideShape(tip,wing,target,charge),false);
  assert.equal(segmentInsideShape(wing,tip,target,charge),false);
 }
 // Independent Bernstein evaluation checks the retained curved locus; clipping
 // must not repair this numerical issue by projecting or nudging its endpoint.
 const at=(c,t)=>{const u=1-t;return p(u**3*c.start.x+3*u*u*t*c.first.x+3*u*t*t*c.second.x+t**3*c.end.x,
  u**3*c.start.y+3*u*u*t*c.first.y+3*u*t*t*c.second.y+t**3*c.end.y);};
 let low=0,high=1;
 for(let i=0;i<60;i++){const t=(low+high)/2;if(at(tail,t).x>tip.x)low=t;else high=t;}
 const endParameter=(low+high)/2;
 for(const t of [0,.2,.5,.8,1]){
  const actual=at(clipped.at(-1),t),expected=at(tail,t*endParameter);
  assert.ok(Math.hypot(actual.x-expected.x,actual.y-expected.y)<1e-8);
 }
 assert.equal(JSON.stringify(curves),before);
});
test('exact boundary membership is opt-in and leaves shape certificate tolerances unchanged',()=>{
 const charge=()=>{},circle=ellipse(0,0),nearEllipse=p(10*Math.sqrt(1-EPSILON/2),0);
 const square={type:'polygon',points:[p(0,0),p(10,0),p(10,10),p(0,10)]},nearPolygon=p(5,EPSILON/2);
 for(const [point,shape] of [[nearEllipse,circle],[nearPolygon,square]]){
  assert.equal(pointInsideShape(point,shape,charge),false);
  assert.equal(pointInsideShape(point,shape,charge,0),true);
  assert.equal(pointInsideShape(point,shape,charge,EPSILON),false);
 }
});
