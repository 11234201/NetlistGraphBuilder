import { FastLayoutError } from './core_graph.mjs';
import { stringPullPortals } from './core_taut_routing.mjs';

// Independent restricted adaptation of Graphviz 16.1.0 dotsplines.c:
// make_regular_edge, straight_len:2031, straight_path:2049. Four consecutive
// unmerged virtual nodes at EXACTLY the same x provide two inner anchors.
// Preserve their vertical middle section and constrain the fitted transitions.
// Unlike upstream recover_slack, this does not mutate any proper node/width.
export function alignedCorridorSections(nodes, chain, corridor, reserve, charge) {
  const runs=[];
  for(let i=1;i+1<chain.length;) {
    charge();const first=nodes[chain[i]];let end=i;
    while(end+2<chain.length&&nodes[chain[end+1]].dummy&&nodes[chain[end+1]].x===first.x) {charge();end++;}
    if(first.dummy&&end-i>=3) runs.push({start:{x:first.x,y:nodes[chain[i+1]].y},end:{x:first.x,y:nodes[chain[end-1]].y}});
    i=end+1;
  }
  if(!runs.length)return null;
  const sections=[];let cursor=corridor.start,gateIndex=0;
  function section(end,straight,startConstrained,endConstrained) {
    if(!(cursor.y>end.y))throw new FastLayoutError('AIG_FAST_DOT_STRAIGHT_INPUT','Non-monotone aligned route section');
    const portals=[];
    while(gateIndex<corridor.gates.length&&corridor.gates[gateIndex].y>=cursor.y){charge();gateIndex++;}
    while(gateIndex<corridor.gates.length&&corridor.gates[gateIndex].y>end.y){
      charge();const gate=corridor.gates[gateIndex++],inset=gate.reserve?Math.min(reserve,(gate.right-gate.left)/4):0;
      portals.push({y:gate.y,left:gate.left+inset,right:gate.right-inset});
    }
    const points=straight?[{...cursor},{...end}]:stringPullPortals(cursor,end,portals,charge).points;
    sections.push({points,straight,startTangent:{x:0,y:startConstrained?-1:0},endTangent:{x:0,y:endConstrained?-1:0}});
    cursor=end;
  }
  for(const run of runs) {section(run.start,false,sections.length>0,true);section(run.end,true,true,true);}
  section(corridor.tip,false,true,false);
  return sections;
}
