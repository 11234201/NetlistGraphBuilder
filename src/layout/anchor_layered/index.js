import { createCanonicalGraph } from './ir.js';
import { orientGraph } from './p1_orientation.js';
import { assignLayers } from './p2_layering.js';
import { buildProperGraph } from './proper_graph.js';
import { orderLayers } from './p3_ordering.js';
import { mergeHyperedgeDummies } from './hyperedge_merge.js';
import { preparePortGeometry } from './port_geometry.js';
import { prepareSelfLoops } from './self_loops.js';
import { placeNodes } from './p4_placement.js';
import { routeEdges } from './p5_routing.js';
import { restoreLogicalEdges } from './restore_edges.js';
import { validateRoutes } from './validate_routes.js';
import { connectedComponents } from './components.js';
import { packComponents } from './component_packing.js';
import { checkCancelled,freezeRecord } from './protocol.js';
import {PhaseError} from './protocol.js';
import {normalizeAnchorProfile,withStructuralOrdering,orderAnchorLayers} from './anchor_profile.js';
import {splitImplicitEndpoints} from './implicit_endpoints.js';
import {createLayoutProgress} from './progress.js';
export { CONTRACT_VERSION,PACKAGE_VERSION,PhaseError } from './protocol.js';

// Offline ES-module entry. Only completed, validated geometry is returned;
// immutable raw phases are opt-in research observations, not partial UI results.
export async function layoutGraph(input,{policy={},signal,onPhase,onProgress,yieldControl,profile='baseline',orderGroups=[]}={}){
  if(!['baseline','anchor','anchor-layered','h08'].includes(profile))throw new PhaseError('p0','unsupported-profile');
  checkCancelled(signal);
  const isAnchor=profile==='anchor'||profile==='anchor-layered'||profile==='h08';
  const anchor=isAnchor?normalizeAnchorProfile(input,orderGroups,profile):null;
  const canonicalInput=createCanonicalGraph(anchor?splitImplicitEndpoints(input):input,policy,{signal});
  const canonical=anchor?withStructuralOrdering(canonicalInput):canonicalInput;
  const observe=typeof onPhase==='function';
  const checkpoint=async(graph,componentId)=>{
    checkCancelled(signal);
    if(observe)await onPhase(graph,componentId);
    if(yieldControl)await yieldControl();
    checkCancelled(signal);
    return graph;
  };
  const members=connectedComponents(canonical.nodes,canonical.edges),results=[],metrics=[];
  const progress=createLayoutProgress(onProgress,members.length,{signal});
  if(members.length)progress?.(0,0);
  const owners=new Map(members.flatMap((ids,index)=>ids.map((id)=>[id,index])));
  const nodeGroups=members.map(()=>[]),edgeGroups=members.map(()=>[]),loopGroups=members.map(()=>[]);
  // Components must be derived from the frozen P0 snapshot. An asynchronous
  // observer may change the caller's DTO while earlier components are running.
  for(const node of canonical.nodes)nodeGroups[owners.get(node.id)].push({...node,
    ports:node.ports.map((port)=>({...port,order:port.declaredOrder??undefined}))});
  const nodeByPort=new Map(canonical.nodes.flatMap((node)=>node.ports.map((port)=>[port.id,node.id])));
  for(const edge of [...canonical.edges,...canonical.selfLoops]){const index=owners.get(nodeByPort.get(edge.sourcePortId));
    (nodeByPort.get(edge.sourcePortId)===nodeByPort.get(edge.targetPortId)?loopGroups:edgeGroups)[index].push(edge);}
  // Distribute each chain once. Filtering every chain for every disconnected
  // component makes a sparse register graph quadratic in component count.
  const componentChains=members.length>1&&canonical.orderChains?.length?members.map(()=>[]):null;
  if(componentChains)for(const chain of canonical.orderChains){
    const local=new Map();
    for(const id of chain){
      const owner=owners.get(id);
      if(!local.has(owner))local.set(owner,[]);
      local.get(owner).push(id);
    }
    for(const [owner,ids] of local)if(ids.length>1)componentChains[owner].push(ids);
  }
  for(let index=0;index<members.length;index++){
    if(index)progress?.(0,index);
    const componentId=members[index][0],phaseOptions={signal,observe};
    const orderChains=componentChains?.[index]??[];
    let graph=members.length===1?canonical:createCanonicalGraph({nodes:nodeGroups[index],edges:[...edgeGroups[index],...loopGroups[index]],orderChains},canonical.options,{signal});
    if(anchor&&members.length!==1)graph=withStructuralOrdering(graph);
    await checkpoint(graph,componentId);let crossings=null,ranking=null;
    for(const phase of [orientGraph,assignLayers,buildProperGraph,orderLayers,mergeHyperedgeDummies,preparePortGeometry,prepareSelfLoops]){
      if(phase===orientGraph)progress?.(1,index);
      if(phase===assignLayers)progress?.(2,index);
      if(phase===buildProperGraph)progress?.(3,index);
      graph=await checkpoint(anchor&&phase===orderLayers?orderAnchorLayers(graph,phaseOptions,anchor):phase(graph,phaseOptions),componentId);
      if(graph.phase==='p3')crossings=graph.phaseData.crossings;
      if(graph.phase==='p2')ranking={optimal:graph.phaseData.optimal,
        components:graph.phaseData.components.map(({iterationLimit,termination,pivotCount,zeroShiftCount,negativeCutCount})=>
          ({iterationLimit,termination,pivotCount,zeroShiftCount,negativeCutCount}))};
    }
    progress?.(4,index);
    graph=await checkpoint(placeNodes(graph,phaseOptions),componentId);
    progress?.(5,index);
    graph=await checkpoint(routeEdges(graph,{...phaseOptions,physicalAnchors:!!anchor}),componentId);
    graph=restoreLogicalEdges(graph,{signal});
    if (members.length > 1) validateRoutes(graph,{signal});
    results.push(graph);metrics.push({componentId,nodeCount:graph.nodes.length,edgeCount:graph.edges.length,
      layerCount:graph.layers.length,crossings:crossings??null,ranking});
  }
  const packed=packComponents(results,canonical.options);
  const result=freezeRecord({contractVersion:canonical.contractVersion,inputDigest:canonical.inputDigest,options:canonical.options,
    phase:'complete',nodes:packed.nodes,edges:packed.edges,width:packed.width,height:packed.height,
    physicalNets:canonical.physicalNets,phaseData:{components:metrics,placements:packed.placements,...(anchor?{profile:anchor}:{})}});
  validateRoutes(result,{signal});checkCancelled(signal);
  return result;
}
