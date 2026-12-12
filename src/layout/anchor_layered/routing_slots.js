import { compareIds, PhaseError, checkCancelled } from './protocol.js';
import { orientRoutingDependencies } from './routing_cycles.js';

function slotGraph(segments) {
  const nodes=segments.map((segment)=>({id:segment.id,canMove:!segment.incoming.length,
    incoming:[],outgoing:[],count:0,remaining:0,slot:0}));
  const byId=new Map(nodes.map((node)=>[node.id,node]));
  const connect=(sourceId,targetId)=>{
    const source=byId.get(sourceId),target=byId.get(targetId);
    if(!source||!target)throw new PhaseError('p5','missing-dependency-segment');
    source.outgoing.push(target);
  };
  return {nodes,connect};
}

export function assignRoutingSlots(segments,dependencies,{signal}={}) {
  checkCancelled(signal);
  const {nodes,connect}=slotGraph(segments);
  for(const edge of dependencies)connect(edge.source,edge.target);
  return assignSlots(nodes,signal);
}

export function assignBoundarySlots(segments,dependencies,{signal,observe=true}={}) {
  checkCancelled(signal);
  const {nodes,connect}=slotGraph(segments);
  const acyclic=orientRoutingDependencies(segments,dependencies,{signal,connect,collect:observe,observe});
  return {...assignSlots(nodes,signal),acyclic};
}

function assignSlots(nodes,signal) {
  // Two transposes in ID order give the same adjacency order as sorting
  // every incoming and outgoing list separately. Keep parallel arcs.
  const sorted=[...nodes].sort((a,b)=>compareIds(a.id,b.id));
  for(const source of sorted) {
    for(const target of source.outgoing)target.incoming.push(source);
    source.remaining=source.outgoing.length;
    source.outgoing.length=0;
  }
  for(const target of sorted) {
    for(const source of target.incoming)source.outgoing.push(target);
    target.count=target.incoming.length;
  }
  const ready=sorted.filter((node)=>!node.count);
  let maxRank=-1;
  for(let index=0;index<ready.length;index++) {
    checkCancelled(signal);
    const source=ready[index];
    for(const target of source.outgoing) {
      target.slot=Math.max(target.slot,source.slot+1);
      maxRank=Math.max(maxRank,target.slot);
      if(--target.count===0)ready.push(target);
    }
  }
  if(ready.length!==nodes.length)throw new PhaseError('p5','cyclic-slot-constraints');
  const rightward=sorted.filter((node)=>!node.remaining&&node.canMove);
  if(maxRank>=0) {
    for(const node of rightward)node.slot=maxRank;
    for(let index=0;index<rightward.length;index++) {
      const target=rightward[index];
      for(const source of target.incoming) {
        if(!source.canMove)continue;
        source.slot=Math.min(source.slot,target.slot-1);
        if(--source.remaining===0)rightward.push(source);
      }
    }
  }
  const slots=new Map(nodes.map(({id,slot})=>[id,slot]));
  return {slots,topologicalOrder:ready.map((node)=>node.id),rightwardOrder:rightward.map((node)=>node.id)};
}
