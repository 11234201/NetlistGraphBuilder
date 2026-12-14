import { createCanonicalGraph } from './ir.js';
import { componentInputs, componentView } from './component_views.js';
import { orientGraph } from './p1_orientation.js';
import { assignLayers } from './p2_layering.js';
import { buildProperGraph, buildLayoutProperGraph } from './proper_graph.js';
import { orderLayers } from './p3_ordering.js';
import { mergeHyperedgeDummies } from './hyperedge_merge.js';
import { preparePortGeometry, prepareLayoutPortGeometry } from './port_geometry.js';
import { prepareSelfLoops, prepareLayoutSelfLoops } from './self_loops.js';
import { placeNodes } from './p4_placement.js';
import { withRoutingNodes } from './routing_nodes.js';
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
export function layoutGraph(input, options = {}) {
  // An async frame can retain its original arguments across every checkpoint.
  // Give it an envelope we own and detach the input after P0 conversion.
  return layoutRequest({ input }, options);
}

async function layoutRequest(request,{policy={},signal,onPhase,onProgress,yieldControl,profile='baseline',orderGroups=[]}){
  let input = request.input;
  request.input = null;
  if(!['baseline','anchor','anchor-layered','h08'].includes(profile))throw new PhaseError('p0','unsupported-profile');
  checkCancelled(signal);
  const isAnchor=profile==='anchor'||profile==='anchor-layered'||profile==='h08';
  const anchor=isAnchor?normalizeAnchorProfile(input,orderGroups,profile):null;
  let canonical=createCanonicalGraph(anchor?splitImplicitEndpoints(input):input,policy,{signal});
  input = null; // Only the canonical snapshot is consumed beyond this point.
  const { contractVersion, inputDigest, options, physicalNets } = canonical;
  const observe=typeof onPhase==='function';
  const privateLayout = anchor?.id === 'anchor' && !observe;
  const expand = privateLayout ? buildLayoutProperGraph : buildProperGraph;
  const geometry = privateLayout ? prepareLayoutPortGeometry : preparePortGeometry;
  const loops = privateLayout ? prepareLayoutSelfLoops : prepareSelfLoops;
  const route = privateLayout
    ? (graph, options) => withRoutingNodes(graph, () => routeEdges(graph, options))
    : routeEdges;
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
  const inputs=members.length>1?componentInputs(canonical,members):null;
  const edgeCount = canonical.edges.length + canonical.selfLoops.length;
  if (inputs) canonical = null;
  for(let index=0;index<members.length;index++){
    if(index)progress?.(0,index);
    const componentId=members[index][0],phaseOptions={signal,observe};
    // Only the first component still has its entire complement available.
    // Observed local nets stay independent of the final global net table.
    let graph = inputs ? componentView(inputs[index], { contractVersion, options }, signal,
      index === 0 && privateLayout ? { inputs, physicalNets, edgeCount } : undefined) : canonical;
    if (inputs) inputs[index] = null;
    members[index] = null;
    canonical = null;
    // P3 consumes a component seed. The completed graph retains the full
    // input digest, but never consumes an extra global ordering digest.
    if(anchor)graph=withStructuralOrdering(graph);
    await checkpoint(graph,componentId);let crossings=null,ranking=null;
    for(const phase of [orientGraph,assignLayers,expand,orderLayers,mergeHyperedgeDummies,geometry,loops]){
      if(phase===orientGraph)progress?.(1,index);
      if(phase===assignLayers)progress?.(2,index);
      if(phase===expand)progress?.(3,index);
      graph=await checkpoint(anchor&&phase===orderLayers?orderAnchorLayers(graph,phaseOptions,anchor):phase(graph,phaseOptions),componentId);
      if(graph.phase==='p3')crossings=graph.phaseData.crossings;
      if(graph.phase==='p2')ranking={optimal:graph.phaseData.optimal,
        components:graph.phaseData.components.map(({iterationLimit,termination,pivotCount,zeroShiftCount,negativeCutCount})=>
          ({iterationLimit,termination,pivotCount,zeroShiftCount,negativeCutCount}))};
    }
    progress?.(4,index);
    graph=await checkpoint(placeNodes(graph,phaseOptions),componentId);
    progress?.(5,index);
    graph=await checkpoint(route(graph,{...phaseOptions,physicalAnchors:!!anchor}),componentId);
    graph=restoreLogicalEdges(graph,{signal});
    if (members.length > 1) validateRoutes(graph,{signal});
    results.push(graph);metrics.push({componentId,nodeCount:graph.nodes.length,edgeCount:graph.edges.length,
      layerCount:graph.layers.length,crossings:crossings??null,ranking});
  }
  const packed=packComponents(results,options);
  const result=freezeRecord({contractVersion,inputDigest,options,
    phase:'complete',nodes:packed.nodes,edges:packed.edges,width:packed.width,height:packed.height,
    physicalNets,phaseData:{components:metrics,placements:packed.placements,...(anchor?{profile:anchor}:{})}});
  validateRoutes(result,{signal});checkCancelled(signal);
  return result;
}
