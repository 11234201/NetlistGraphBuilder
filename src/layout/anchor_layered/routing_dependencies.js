import { PhaseError, compareIds, checkCancelled } from './protocol.js';
import { ORTHOGONAL_ROUTING_PROFILE as profile } from './policy.js';
import { RoutingArcs } from './routing_arcs.js';

export function lowerBound(values, value, strict = false) {
  let low=0, high=values.length;
  while (low<high) { const mid=(low+high)>>>1;
    if (values[mid]<value || strict && values[mid]===value) low=mid+1; else high=mid; }
  return low;
}
export function connectionCrossings(coordinates, segment) {
  return lowerBound(coordinates,segment.end,true)-lowerBound(coordinates,segment.start);
}
function connectionConflicts(a,b,criticalThreshold,conflictThreshold) {
  let first=0, second=0, count=0;
  if (!a.length || !b.length) return 0;
  while (true) {
    const left=a[first], right=b[second];
    if (left>right-criticalThreshold && left<right+criticalThreshold) return -1;
    if (left>right-conflictThreshold && left<right+conflictThreshold) count++;
    if (left<=right && first+1<a.length) first++;
    else if (right<=left && second+1<b.length) second++;
    else return count;
  }
}
export function pairDependencies(a,b,criticalThreshold,edgeSpacing) {
  const result=[];
  emitPair(a,b,criticalThreshold,edgeSpacing,a,b,
    (source,target,type,weight)=>result.push({source:source.id,target:target.id,type,weight}));
  return result;
}

function emitPair(a,b,criticalThreshold,edgeSpacing,left,right,add) {
  if (Math.abs(a.start-a.end)<profile.tolerance || Math.abs(b.start-b.end)<profile.tolerance) return;
  const first=connectionConflicts(a.outgoing,b.incoming,criticalThreshold,edgeSpacing*profile.conflictThresholdFactor);
  const second=connectionConflicts(b.outgoing,a.incoming,criticalThreshold,edgeSpacing*profile.conflictThresholdFactor);
  if (first===-1 || second===-1) {
    if (first===-1) add(right,left,'CRITICAL',profile.criticalWeight);
    if (second===-1) add(left,right,'CRITICAL',profile.criticalWeight);
  } else {
    const one=first*profile.conflictPenalty+profile.crossingPenalty*(connectionCrossings(a.outgoing,b)+connectionCrossings(b.incoming,a));
    const two=second*profile.conflictPenalty+profile.crossingPenalty*(connectionCrossings(b.outgoing,a)+connectionCrossings(a.incoming,b));
    if (one<two) add(left,right,'REGULAR',two-one);
    else if (one>two) add(right,left,'REGULAR',one-two);
    else if (one>0) { add(left,right,'REGULAR',0); add(right,left,'REGULAR',0); }
  }
}

// Balanced static interval index for crossing candidates; maxEnd prunes disjoint subtrees.
export function createIntervalQuery(segments) {
  const sorted=[...segments].sort((a,b)=>a.start-b.start || compareIds(a.id,b.id));
  const build=(low,high)=> {
    if (low===high) return null;
    const middle=(low+high)>>>1, left=build(low,middle), right=build(middle+1,high), segment=sorted[middle];
    return { segment,left,right,maxEnd:Math.max(segment.end,left?.maxEnd??-Infinity,right?.maxEnd??-Infinity) };
  };
  const tree=build(0,sorted.length);
  return (start,end,visit)=> {
    const stack=tree?[tree]:[];
    while(stack.length) {
      const current=stack.pop();
      if(current.maxEnd<start) continue;
      if(current.segment.start<=end && current.segment.end>=start) visit(current.segment);
      if(current.left) stack.push(current.left);
      if(current.right && current.segment.start<=end) stack.push(current.right);
    }
  };
}

export function buildDependencies(segments,criticalThreshold,edgeSpacing,{signal,focusIds,compact=false}={}) {
  if(!Number.isFinite(criticalThreshold)||criticalThreshold<0||!Number.isFinite(edgeSpacing)||edgeSpacing<0) {
    throw new PhaseError('p5','invalid-dependency-policy');
  }
  const ids=new Set();
  for(const segment of segments) {
    if(typeof segment.id!=='string'||ids.has(segment.id)||![segment.start,segment.end].every(Number.isFinite)
      ||segment.start>segment.end) throw new PhaseError('p5','invalid-routing-segment',[segment.id]);
    ids.add(segment.id);
    for(const coordinates of [segment.incoming,segment.outgoing]) {
      if(!Array.isArray(coordinates)||coordinates.some((value,index)=>!Number.isFinite(value)
        ||index>0&&value<=coordinates[index-1]||value<segment.start||value>segment.end)) {
        throw new PhaseError('p5','invalid-connection-coordinates',[segment.id]);
      }
    }
  }
  const active=segments.filter((segment)=>segment.end-segment.start>=profile.tolerance).sort((a,b)=>compareIds(a.id,b.id));
  // Intern identities once: candidate visits must not repeatedly compare or stringify
  // potentially very long canonical port IDs. Raw-ID order still owns orientation.
  const ordinal=new Map(active.map((segment,index)=>[segment,index]));
  const serialized=active.map((segment)=>JSON.stringify(segment.id));
  const serializedOrder=active.map((_,index)=>index).sort((a,b)=>compareIds(serialized[a],serialized[b]));
  const serializedRank=[];
  serializedOrder.forEach((index,rank)=>{serializedRank[index]=rank;});
  const queryIntervals = createIntervalQuery(active);
  const endpoints = (side) => active.flatMap((segment) => segment[side].map((value) => ({ value, segment })))
    .sort((a, b) => a.value - b.value);
  const incoming = endpoints('incoming'), outgoing = endpoints('outgoing');
  const incomingValues = incoming.map((point) => point.value), outgoingValues = outgoing.map((point) => point.value);
  const padding = Math.max(criticalThreshold, edgeSpacing * profile.conflictThresholdFactor);
  const dependencies = compact ? new RoutingArcs(active) : [];
  const add = compact
    ? (source,target,type,weight) => dependencies.append(source,target,type,weight)
    : (source,target,type,weight) => dependencies.push({source:active[source].id,target:active[target].id,type,weight});
  let candidatePairCount = 0;
  // Emit each canonical pair immediately. Only the current segment's hits need
  // deduplication, even when the interval index discovers a dense boundary.
  for (const first of serializedOrder) {
    checkCancelled(signal);
    const segment = active[first], hits = new Set();
    const collect = (other) => {
      const second = ordinal.get(other);
      if (second > first && (!focusIds || focusIds.has(segment.id) || focusIds.has(other.id))) hits.add(second);
    };
    queryIntervals(segment.start, segment.end, collect);
    const collectNearby = (coordinates, values, points) => {
      for (const value of coordinates) {
        const end = lowerBound(values, value + padding);
        for (let i = lowerBound(values, value - padding, true); i < end; i++) collect(points[i].segment);
      }
    };
    collectNearby(segment.incoming, outgoingValues, outgoing);
    collectNearby(segment.outgoing, incomingValues, incoming);
    candidatePairCount += hits.size;
    for (const second of [...hits].sort((a, b) => serializedRank[a] - serializedRank[b])) {
      emitPair(segment, active[second], criticalThreshold, edgeSpacing, first, second, add);
    }
  }
  return { dependencies, candidatePairCount, segmentCount: segments.length };
}
