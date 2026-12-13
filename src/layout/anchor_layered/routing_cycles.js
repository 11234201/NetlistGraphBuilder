import { compareIds, PhaseError, checkCancelled } from './protocol.js';
import { PriorityQueue } from './priority_queue.js';
import { RoutingArcs } from './routing_arcs.js';

const dependencyOrder=(a,b)=>compareIds(a.source,b.source)||compareIds(a.target,b.target)
  ||compareIds(a.type,b.type)||a.weight-b.weight;

// Compact ordinals only cover active segments. Bind by ID once so straight
// segments, permutations and the rank used for feedback ties stay independent.
function bindArcs(dependencies, state, criticalOnly) {
  if (dependencies instanceof RoutingArcs) {
    const nodes = dependencies.ids.map(id => state.get(id));
    return {
      visit: callback => dependencies.visit(nodes, callback),
      adjacent: (handles, outgoing, callback) => dependencies.visitAdjacent(nodes, handles, outgoing, callback)
    };
  }
  return {
    visit(callback) {
      for (const edge of dependencies) {
        const source = state.get(edge.source), target = state.get(edge.target);
        // Check endpoints before reading fields of caller-owned records.
        if (!source || !target) throw new PhaseError('p5','missing-dependency-segment');
        if (criticalOnly && edge.type !== 'CRITICAL') continue;
        const weight = edge.weight;
        callback(source, target, edge.type, weight, edge);
      }
    },
    adjacent(edges, outgoing, callback) {
      for (const edge of edges) {
        const peer = state.get(outgoing ? edge.target : edge.source);
        if (!peer.active) continue;
        const weight = edge.weight;
        callback(peer, edge.type === 'CRITICAL', weight);
      }
    }
  };
}

function arcRecord(source, target, type, weight, handle) {
  return typeof handle === 'number' ? {source:source.id, target:target.id, type, weight} : handle;
}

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
  const arcs=bindArcs(dependencies,state,criticalOnly);
  let hasCritical=false;
  arcs.visit((source,target,type,weight,handle)=>{
    if(!source||!target)throw new PhaseError('p5','missing-dependency-segment');
    if(criticalOnly&&type!=='CRITICAL')return;
    // Zero-weight preferences only participate in the final orientation.
    if(weight>0){target.inEdges.push(handle);source.outEdges.push(handle);}
    source.outgoing+=weight;target.incoming+=weight;
    if(type==='CRITICAL') {hasCritical=true;source.criticalOutgoing+=weight;target.criticalIncoming+=weight;}
  });
  if(criticalOnly&&!hasCritical) {
    // All nodes are sinks, removed by ascending ID and then reversed.
    return {order:nodes.map((node)=>node.id).reverse(),arcs,hasCritical};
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
  const removeIncoming=(target,isCritical,weight)=>{
    if(!target.active)return;
    target.incoming-=weight;
    if(isCritical)target.criticalIncoming-=weight;
    refresh(target);
  };
  const removeOutgoing=(source,isCritical,weight)=>{
    if(!source.active)return;
    source.outgoing-=weight;
    if(isCritical)source.criticalOutgoing-=weight;
    refresh(source);
  };
  const remove=(node,right)=> {
    node.active=false;activeNodes.delete(node);remaining--;(right?last:first).push(node.id);
    arcs.adjacent(node.outEdges,true,removeIncoming);
    arcs.adjacent(node.inEdges,false,removeOutgoing);
    // The slot pass needs positions only. Release adjacency before it starts.
    node.outEdges.length=0;
    node.inEdges.length=0;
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
  return {order,arcs,hasCritical};
}

export function feedbackDependencies(segments,dependencies,criticalOnly=false,{signal}={}) {
  const {order,arcs,hasCritical}=feedbackOrder(segments,dependencies,criticalOnly,signal);
  if(criticalOnly&&!hasCritical)return {order,feedback:[]};
  const feedback=[];
  arcs.visit((source,target,type,weight,handle)=>{
    if((!criticalOnly||type==='CRITICAL')&&source.position>target.position) {
      feedback.push(arcRecord(source,target,type,weight,handle));
    }
  });
  feedback.sort(dependencyOrder);
  if(!criticalOnly&&feedback.some((edge)=>edge.type==='CRITICAL'))throw new PhaseError('p5','unresolved-critical-cycle');
  return {order,feedback};
}

// Feed the slot graph directly. Only phase observers and stand-alone callers
// need a materialized, canonically sorted copy of every oriented dependency.
export function orientRoutingDependencies(segments,dependencies,{signal,connect,connectRanks,collect=true,observe=true}={}) {
  const {order,arcs}=feedbackOrder(segments,dependencies,false,signal);
  const feedback=[],oriented=[];
  arcs.visit((source,target,type,weight,handle)=>{
    if(source.position>target.position) {
      if(type==='CRITICAL')throw new PhaseError('p5','unresolved-critical-cycle');
      if(observe)feedback.push(arcRecord(source,target,type,weight,handle));
      if(weight<=0)return;
      connectRanks?.(target.rank,source.rank);
      connect?.(target.id,source.id);
      if(collect)oriented.push({...arcRecord(source,target,type,weight,handle),source:target.id,target:source.id});
    } else {
      connectRanks?.(source.rank,target.rank);
      connect?.(source.id,target.id);
      if(collect)oriented.push(arcRecord(source,target,type,weight,handle));
    }
  });
  const decisions=feedback.sort(dependencyOrder).map((edge)=>({action:edge.weight===0?'remove':'reverse',dependency:{...edge}}));
  return {order,decisions,dependencies:oriented.sort(dependencyOrder)};
}

export function removeRegularCycles(segments,dependencies,{signal,observe=true}={}) {
  return orientRoutingDependencies(segments,dependencies,{signal,observe});
}
