import { compareIds, PhaseError, checkCancelled } from './protocol.js';
import { PriorityQueue } from './priority_queue.js';

const dependencyOrder=(a,b)=>compareIds(a.source,b.source)||compareIds(a.target,b.target)
  ||compareIds(a.type,b.type)||a.weight-b.weight;

// Weighted Eades feedback ordering with mandatory critical-edge precedence. Indexed
// lazy heaps replace the source's full remaining-set max-outflow scans, preserving stable ties.
function feedbackOrder(segments,dependencies,criticalOnly,signal) {
  checkCancelled(signal);
  // Compare long canonical segment IDs once, not at every heap operation.
  const nodes=[...segments].sort((a,b)=>compareIds(a.id,b.id)).map(({id},rank)=>({
    id,rank,incoming:0,outgoing:0,criticalIncoming:0,criticalOutgoing:0,version:0,active:true,
    queuedSink:false,queuedSource:false,queuedCritical:false,inEdges:[],outEdges:[],position:-1
  }));
  const state=new Map(nodes.map((node)=>[node.id,node]));
  let hasCritical=false;
  for(const edge of dependencies) {
    const source=state.get(edge.source),target=state.get(edge.target);
    if(!source||!target)throw new PhaseError('p5','missing-dependency-segment');
    if(criticalOnly&&edge.type!=='CRITICAL')continue;
    // Zero-weight preferences only participate in the final orientation.
    if(edge.weight>0){target.inEdges.push(edge);source.outEdges.push(edge);}
    source.outgoing+=edge.weight;target.incoming+=edge.weight;
    if(edge.type==='CRITICAL') {hasCritical=true;source.criticalOutgoing+=edge.weight;target.criticalIncoming+=edge.weight;}
  }
  if(criticalOnly&&!hasCritical) {
    // All nodes are sinks, removed by ascending ID and then reversed.
    return {order:nodes.map((node)=>node.id).reverse(),state,hasCritical};
  }
  const byId=(a,b)=>a.rank-b.rank;
  const sources=new PriorityQueue(byId),sinks=new PriorityQueue(byId),critical=new PriorityQueue(byId);
  const activeNodes = new Set(nodes);
  const maxFlowOrder = (a,b) => b.flow-a.flow || byId(a,b);
  const flowEntry = (node) => ({rank:node.rank,version:node.version,flow:node.outgoing-node.incoming});
  let maxFlow = null;
  const rebuildMaxFlow = () => {
    maxFlow = new PriorityQueue(maxFlowOrder);
    for (const node of activeNodes) maxFlow.push(flowEntry(node));
  };
  const refresh=(node)=> {
    node.version++;
    if (maxFlow) {
      if (maxFlow.size > 3 * activeNodes.size + 32) rebuildMaxFlow();
      else maxFlow.push(flowEntry(node));
    }
    // Degrees only decrease. Each node can enter each of these states once.
    if (node.outgoing <= 0 && !node.queuedSink) {
      sinks.push(node); node.queuedSink = true;
    } else if (node.incoming <= 0 && node.outgoing > 0 && !node.queuedSource) {
      sources.push(node); node.queuedSource = true;
    }
    if (!criticalOnly && node.criticalOutgoing > 0 && node.criticalIncoming <= 0 && !node.queuedCritical) {
      critical.push(node); node.queuedCritical = true;
    }
  };
  for(const node of nodes)refresh(node);
  const take=(queue,predicate)=> {
    while(queue.size) {const item=queue.pop(),node=nodes[item.rank];
      if(node.active&&node.version===item.version&&predicate(node))return node;}
    return null;
  };
  const first=[],last=[];
  let remaining=segments.length;
  const remove=(node,right)=> {
    node.active=false;activeNodes.delete(node);remaining--;(right?last:first).push(node.id);
    for(const edge of node.outEdges) {
      const target=state.get(edge.target);
      if(target.active) {target.incoming-=edge.weight;if(edge.type==='CRITICAL')target.criticalIncoming-=edge.weight;refresh(target);}
    }
    for(const edge of node.inEdges) {
      const source=state.get(edge.source);
      if(source.active) {source.outgoing-=edge.weight;if(edge.type==='CRITICAL')source.criticalOutgoing-=edge.weight;refresh(source);}
    }
  };
  while(remaining) {
    checkCancelled(signal);
    let node;
    while((node=take(sinks,(entry)=>entry.outgoing<=0)))remove(node,true);
    while((node=take(sources,(entry)=>entry.incoming<=0&&entry.outgoing>0)))remove(node,false);
    if(remaining) {
      node=!criticalOnly?take(critical,(entry)=>entry.criticalOutgoing>0&&entry.criticalIncoming<=0):null;
      if (!node) {
        if (!maxFlow) rebuildMaxFlow();
        node = take(maxFlow,()=>true);
      }
      remove(node,false);
    }
  }
  const order=[...first,...last.reverse()];
  order.forEach((id,index)=>{state.get(id).position=index;});
  return {order,state,hasCritical};
}

export function feedbackDependencies(segments,dependencies,criticalOnly=false,{signal}={}) {
  const {order,state,hasCritical}=feedbackOrder(segments,dependencies,criticalOnly,signal);
  if(criticalOnly&&!hasCritical)return {order,feedback:[]};
  const feedback=dependencies.filter((edge)=>(!criticalOnly||edge.type==='CRITICAL')&&state.get(edge.source).position>state.get(edge.target).position)
    .sort(dependencyOrder);
  if(!criticalOnly&&feedback.some((edge)=>edge.type==='CRITICAL'))throw new PhaseError('p5','unresolved-critical-cycle');
  return {order,feedback};
}

// Feed the slot graph directly. Only phase observers and stand-alone callers
// need a materialized, canonically sorted copy of every oriented dependency.
export function orientRoutingDependencies(segments,dependencies,{signal,connect,collect=true,observe=true}={}) {
  const {order,state}=feedbackOrder(segments,dependencies,false,signal);
  const feedback=[],oriented=[];
  for(const edge of dependencies) {
    const source=state.get(edge.source),target=state.get(edge.target);
    if(source.position>target.position) {
      if(edge.type==='CRITICAL')throw new PhaseError('p5','unresolved-critical-cycle');
      if(observe)feedback.push(edge);
      if(edge.weight<=0)continue;
      connect?.(target.id,source.id);
      if(collect)oriented.push({...edge,source:edge.target,target:edge.source});
    } else {
      connect?.(source.id,target.id);
      if(collect)oriented.push(edge);
    }
  }
  const decisions=feedback.sort(dependencyOrder).map((edge)=>({action:edge.weight===0?'remove':'reverse',dependency:{...edge}}));
  return {order,decisions,dependencies:oriented.sort(dependencyOrder)};
}

export function removeRegularCycles(segments,dependencies,{signal,observe=true}={}) {
  return orientRoutingDependencies(segments,dependencies,{signal,observe});
}
