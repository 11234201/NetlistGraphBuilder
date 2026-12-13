import {requireOrderGroup,requireEqualOrderGroup,ORDER_GROUP_POLICY} from './order_group_contract.js';
import {compareIds,freezeRecord} from './protocol.js';
import {compareJson} from './json_stream.js';
import {countCrossings} from './crossing_counter.js';
import {forecastOrderGroupBands} from './order_group_bands.js';
import {scoreOrderGroups} from './order_group_score.js';
import {validateProperGraph} from './validate_proper.js';
import {orderChainsAreMonotonic,orderChainsByLayer} from './order_chains.js';
export function buildOrderGroupCandidates(graph,entries,bands){
  const membership=new Map(entries.map(entry=>[entry.nodeId,entry.membershipKey]));
  requireEqualOrderGroup(membership.size,entries.length);
  const byRank=new Map(graph.layers.map(layer=>[layer.index,layer]));
  const rankById=new Map(graph.layers.flatMap(layer=>layer.nodeIds.map(id=>[id,layer.index])));
  const originalPositions=new Map(graph.layers.flatMap(layer=>layer.nodeIds.map((id,index)=>[id,index])));
  const covered=new Set();
  for(const band of bands)for(const id of band.nodeIds){
    requireOrderGroup(byRank.has(band.rank)&&rankById.get(id)===band.rank&&membership.has(id));
    requireOrderGroup(!covered.has(id),'overlapping bands');covered.add(id);
  }
  requireEqualOrderGroup(covered.size,membership.size,'uncovered memberships');
  return ['original','band-first','band-center'].map(policy=>{
    const layers=graph.layers.map(layer=>({...layer,nodeIds:[...layer.nodeIds]})),layerByRank=new Map(layers.map(layer=>[layer.index,layer]));
    if(policy!=='original')for(const band of bands){
      const layer=layerByRank.get(band.rank),positions=originalPositions;
      const ids=band.nodeIds.toSorted((a,b)=>positions.get(a)-positions.get(b)),groups=new Map();
      for(const id of ids){const key=membership.get(id);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(id);}
      const center=group=>group.reduce((sum,id)=>sum+positions.get(id),0)/group.length;
      const ordered=[...groups].toSorted(([a,left],[b,right])=>
        (policy==='band-first'?positions.get(left[0])-positions.get(right[0]):center(left)-center(right))||(a<b?-1:a>b?1:0)).flatMap(([,group])=>group);
      ids.forEach((id,index)=>{layer.nodeIds[positions.get(id)]=ordered[index];});
    }
    const positions=new Map(layers.flatMap(layer=>layer.nodeIds.map((id,order)=>[id,order])));
    const nodes=graph.nodes.map(node=>({...node,order:positions.get(node.id)}));
    return {policy,graph:{...graph,nodes,layers}};
  });
}

const unproven = Symbol();

// The boundary can be shallowly frozen. For plain layout records, a frozen
// object is a safe witness only when every serialized field is immutable too.
// Share such subtrees; snapshot mutable paths and accessor values before the
// candidates run. No giant JSON string or duplicate of a deep-frozen graph.
// An early proof must not invoke getters ahead of candidate diagnostics.
function snapshotFields(value, proofOnly = false, ancestors = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  const frozen = Object.isFrozen(value);
  if (proofOnly && (!frozen || ancestors.has(value))) return unproven;
  if (ancestors.has(value)) throw new TypeError('Converting circular structure to JSON');
  ancestors.add(value);
  const keys = Array.isArray(value) ? null : Object.keys(value);
  const length = keys ? keys.length : value.length;
  const allocate = () => keys ? Object.create(null) : new Array(length);
  let saved = frozen ? value : allocate();
  for (let i = 0; i < length; i++) {
    const key = keys ? keys[i] : i;
    const property = Object.getOwnPropertyDescriptor(value, key);
    const data = property && 'value' in property;
    if (proofOnly && !data) return unproven;
    const current = data ? property.value : value[key];
    const snapshot = snapshotFields(current, proofOnly, ancestors);
    if (snapshot === unproven) return unproven;
    if (saved === value && (!data || !Object.is(snapshot, current))) {
      saved = allocate();
      for (let j = 0; j < i; j++) {
        const previous = keys ? keys[j] : j;
        saved[previous] = value[previous];
      }
    }
    if (saved !== value) saved[key] = snapshot;
  }
  ancestors.delete(value);
  return saved;
}

function orderedNodes(nodes) {
  for (let i = 1; i < nodes.length; i++) {
    if (nodes[i - 1].id > nodes[i].id) return nodes.toSorted((a, b) => compareIds(a.id, b.id));
  }
  return nodes;
}

// Sorting by canonical ID allows array permutations. Ignore only the node's
// own order field: port order and object key order remain significant.
function sameMeasurements(candidate, original, immutable) {
  if (candidate.length !== original.length) return false;
  const left = orderedNodes(candidate), right = orderedNodes(original);
  const measured = ({ order, ...node }) => node;
  for (let i = 0; i < left.length; i++) {
    const a = measured(left[i]), b = measured(right[i]);
    // Both sweeps normally share all nested records (ports, margins, etc.).
    if (immutable) {
      const keys = Object.keys(a), expected = Object.keys(b);
      if (keys.length === expected.length &&
          keys.every((key, j) => key === expected[j] && Object.is(a[key], b[key]))) continue;
    }
    if (compareJson(a, b) !== 0) return false;
  }
  return true;
}

function precedes(tuple, best, layers, bestLayers) {
  for (let i = 0; i < tuple.length; i++) {
    if (tuple[i] !== best[i]) return tuple[i] < best[i];
  }
  return compareJson(layers, bestLayers) < 0;
}

export function selectOrderGroupCandidate(graph,entries,{extraCandidates=[]}={}){
  validateProperGraph(graph);requireOrderGroup(Object.isFrozen(graph),'P3 boundary must be immutable');
  requireOrderGroup(extraCandidates.length<=ORDER_GROUP_POLICY.extraCandidateLimit,'fixed candidate budget exceeded');
  let immutable=false;
  for(const candidate of extraCandidates){validateProperGraph(candidate.graph);
    immutable=snapshotFields(graph,true)===graph;
    const proposed=candidate.graph.edges, original=graph.edges;
    requireOrderGroup((immutable&&proposed===original)||compareJson(proposed,original)===0,'candidate changed topology');
    requireEqualOrderGroup(candidate.graph.inputDigest,graph.inputDigest);
    requireOrderGroup(sameMeasurements(candidate.graph.nodes,graph.nodes,immutable),'candidate changed measured node or ports');
  }
  const before=immutable?graph:snapshotFields(graph),forecast=forecastOrderGroupBands(graph,entries);
  const baselineCrossings=countCrossings(graph),evidence=[];
  requireEqualOrderGroup(baselineCrossings,graph.phaseData.crossings);
  let selected=null,selectedTuple=null;
  const chainsByLayer=orderChainsByLayer(graph);
  for(const candidate of [...buildOrderGroupCandidates(graph,entries,forecast.bands),...extraCandidates]){
    const positions=new Map(candidate.graph.layers.flatMap(layer=>layer.nodeIds.map((id,index)=>[id,index])));
    const valid=(graph.orderConstraints??[]).every(({before,after})=>positions.get(before)<positions.get(after))
      && orderChainsAreMonotonic(candidate.graph,chainsByLayer);
    const crossings=countCrossings(candidate.graph),orderedBands=forecast.bands.map(band=>({...band,
      nodeIds:band.nodeIds.toSorted((a,b)=>positions.get(a)-positions.get(b))}));
    const score=scoreOrderGroups(orderedBands,entries),admissible=valid&&crossings<=baselineCrossings;
    const tuple=[score.fragmentedGroupCount,score.extraIntervals,crossings];
    evidence.push({policy:candidate.policy,valid,crossings,admissible,score,layers:candidate.graph.layers});
    if(admissible&&(!selected||precedes(tuple,selectedTuple,candidate.graph.layers,selected.graph.layers))){
      selected=candidate;selectedTuple=tuple;
    }
  }
  requireOrderGroup(selected,'no admissible original candidate');
  if(before!==graph)requireEqualOrderGroup(compareJson(graph,before),0);
  const result={...selected.graph,phaseData:{...selected.graph.phaseData,crossings:selectedTuple[2],
    researchCohesion:{policy:selected.policy,scoreTuple:selectedTuple,baselineCrossings,candidates:evidence}}};
  validateProperGraph(result);return freezeRecord(result);
}
