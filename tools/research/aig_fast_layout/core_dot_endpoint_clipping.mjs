import { pointInsideShape } from './core_curve_geometry.mjs';

// Graphviz's pipeline fits center-port paths before clipping incident shapes.
// Preserve the exact Bezier locus with de Casteljau splits; the caller must
// certify every final curve and arrow against ALL shapes after clipping.
const mix = (a,b,t) => ({x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t});
const distance = (a,b) => Math.hypot(a.x-b.x,a.y-b.y);
function split(c,t) {
  const a=mix(c.start,c.first,t),b=mix(c.first,c.second,t),d=mix(c.second,c.end,t);
  const e=mix(a,b,t),f=mix(b,d,t),m=mix(e,f,t);
  return [{start:c.start,first:a,second:e,end:m},{start:m,first:f,second:d,end:c.end}];
}
const reverse = list => [...list].reverse().map(c=>({start:c.end,first:c.second,second:c.first,end:c.start}));
function clipStart(cubics,shape,clearance,charge) {
  // Clip on the mathematical boundary, not the intrusion predicate's tolerated
  // interior. Otherwise reversed arrow-edge arithmetic can put a clipped tip
  // back inside that tolerance and reject a geometrically valid endpoint.
  const inside=point=>pointInsideShape(point,shape,charge,0);
  if (!cubics.length || !inside(cubics[0].start)) return null;
  let index=0;
  while(index<cubics.length && inside(cubics[index].end)){charge();index++;}
  if(index===cubics.length)return null;
  const curve=cubics[index];let low=0,high=1;
  // Each update retains an interior/exterior bracket; monotonic distance or
  // monotonic point membership is not assumed for the entire input cubic.
  for(let step=0;step<48;step++){
    charge();const middle=(low+high)/2,point=split(curve,middle)[0].end;
    if(inside(point))low=middle;else high=middle;
  }
  const boundary=split(curve,high)[0].end;
  if(clearance>0){
    if(distance(boundary,curve.end)<=clearance)return null;
    low=high;high=1;
    for(let step=0;step<48;step++){
      charge();const middle=(low+high)/2,point=split(curve,middle)[0].end;
      if(distance(boundary,point)<clearance)low=middle;else high=middle;
    }
  }
  charge(cubics.length-index);
  return [split(curve,high)[1],...cubics.slice(index+1)];
}
export function clipDotSplineEndpoints(cubics,sourceShape,targetShape,clearance,charge) {
  const from=clipStart(cubics,sourceShape,clearance,charge);
  if(!from)return null;
  const to=clipStart(reverse(from),targetShape,0,charge);
  return to?reverse(to):null;
}
