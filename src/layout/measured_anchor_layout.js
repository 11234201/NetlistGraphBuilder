import { IdMap } from './anchor_layered/id_map.js';
import { PhaseError } from './anchor_layered/index.js';
import { executeNativeLayout } from './native_layout_execution.js';
import { notifyLayoutProgress } from './anchor_layered/progress.js';
import { getConnectionPoint,computeBoundsWithRoutes,computeSafeLayoutExtent } from './nodeGeometry.js';
import { materializeMeasuredGraph, hasLocalMeasuredPorts } from './measured_geometry.js';
import { createMeasuredNativePorts, isMeasuredEndpointProjected } from './native_measured_ports.js';
import { normalizePolicy } from './anchor_layered/policy.js';
import { normalizeLayoutPolicy } from './layoutPolicy.js';
import { MEASURED_GRAPH_CONTRACT } from '../contracts/measured_graph.js';
import { getNetGroupKey } from './layoutTopology.js';
import { buildWireRoutes } from './wireRoutes.js';
import { placeWireLabels } from './wireLabelPlacement.js';
import { finalizeLayoutGraph } from './layoutValidator.js';

export const ANCHOR_LAYERED_LAYOUT_PROVIDER_ID='native-layered';
export const NATIVE_LAYERED_LAYOUT_PROVIDER_ID=ANCHOR_LAYERED_LAYOUT_PROVIDER_ID;

const isAnchorProfile = (profile) => profile === 'anchor' || profile === 'anchor-layered' || profile === 'h08';

// Keep the original encoded lookup for foreign records that may expose live
// port getters. The ordinary snapshot path retains no conversion indexes.
const lookupProjection = endpoint => (node, pin, role) => endpoint(node, pin, role).projected;

function nativeRequest(measuredGraph, graph, measured, options, cellSpacing) {
  const nodeById = new IdMap();
  for (const node of measured) nodeById.set(node.id, node);
  const policy = normalizePolicy({ nodeNodeSpacing:40+cellSpacing,nodeNodeBetweenLayers:72+cellSpacing,
    ...options.nativeLayered?.policy });
  const { portsByNode, endpoint } = createMeasuredNativePorts(measured, policy);
  const input={orderChains:measuredGraph.measurements.orderChains,
    nodes:measured.map((node)=>({id:node.id,displayName:node.label??node.id,width:node.width,height:node.height,
    ...(node.nodeSpacing === undefined ? {} : { nodeSpacing: node.nodeSpacing }),
    ports: portsByNode.get(node.id)})),edges:graph.edges.map((edge)=>{
    const sourceNode=nodeById.get(edge.source),targetNode=nodeById.get(edge.target);
    if(!sourceNode||!targetNode)throw new PhaseError('adapter','missing-endpoint-node',[edge.id]);
    const source=endpoint(sourceNode,edge.sourcePin,'source').native,
      target=endpoint(targetNode,edge.targetPin,'target').native;
    return {id:edge.id,physicalNetId:getNetGroupKey(edge),sourcePortId:source.id,targetPortId:target.id,
      minimumLength:edge.minimumLength??1};
  })};
  const projected = hasLocalMeasuredPorts(graph) ? isMeasuredEndpointProjected : lookupProjection(endpoint);
  return { input, policy, projected };
}

// Shared product adapter; the registry explicitly selects the accepted AnchorLayered (H08) profile.
// Measurement and public DTO conversion only; no coordinate or route repair pass.
export class MeasuredAnchorLayoutProvider{
  constructor({profile='anchor'}={}){
    const isAnchor = isAnchorProfile(profile);
    this.id=NATIVE_LAYERED_LAYOUT_PROVIDER_ID;
    this.label=isAnchor?'AnchorLayered':'AnchorLayered Baseline (Experimental)';
    this.experimental=!isAnchor;
    this.executionMode='async';
    this.profile=profile;
    this.measurementContract=MEASURED_GRAPH_CONTRACT;
  }
  async layoutMeasured(measuredGraph,options={}){
    const graph=materializeMeasuredGraph(measuredGraph);
    const spacing=options.layoutPolicy?.spacing??{};
    const cellSpacing=normalizeLayoutPolicy(options.layoutPolicy??{}).spacing.cellSpacing;
    const measured=graph.nodes;
    let { input, policy, projected } = nativeRequest(measuredGraph, graph, measured, options, cellSpacing);
    const pending=executeNativeLayout(input,{profile:this.profile,
      orderGroups:isAnchorProfile(this.profile)?measuredGraph.measurements.orderGroups:[],
      policy,signal:options.signal,onPhase:options.nativeLayered?.onPhase,onProgress:options.onProgress,
      yieldControl:options.nativeLayered?.yieldControl});
    // Release our own references only. The worker has posted the request
    // or the in-process path has consumed it before its first checkpoint.
    input = null;
    measuredGraph = null;
    const result = await pending;
    const nodePositions=new Map(result.nodes.map((node)=>[node.id,node])),edgeRoutes=new Map(result.edges.map((edge)=>[edge.id,edge]));
    const margin=spacing.margin??32;
    const nodes=measured.map((node)=>({...node,x:nodePositions.get(node.id).x+margin,y:nodePositions.get(node.id).y+margin}));
    const positionedById=new Map(nodes.map((node)=>[node.id,node]));
    const routed=graph.edges.map((edge)=>{
      const points=edgeRoutes.get(edge.id).points.map((point)=>({x:point.x+margin,y:point.y+margin}));
      // Project port anchors from the emitted node frame, not (x + port) +
      // margin: floating addition is not associative. This is DTO/frame
      // conversion only; intermediate bends and layer/node positions stay fixed.
      const source = positionedById.get(edge.source), target = positionedById.get(edge.target);
      const first = getConnectionPoint(source, edge.sourcePin, 'source');
      const last = getConnectionPoint(target, edge.targetPin, 'target');
      if (projected(source, edge.sourcePin, 'source')) {
        points[0].x = first.x;
        points.unshift(first);
      } else points[0] = first;
      if (projected(target, edge.targetPin, 'target')) {
        points.at(-1).x = last.x;
        points.push(last);
      } else points[points.length - 1] = last;
      return {...edge,points,routeKind:'anchor-layered-orthogonal',routeStatus:'routed'};
    });
    notifyLayoutProgress(options.onProgress, { phase: 'layout.labels', detail: 'Placing labels' });
    const edges=placeWireLabels(routed,nodes);
    notifyLayoutProgress(options.onProgress, { phase: 'layout.wires', detail: 'Building wire routes' });
    const wireRoutes=buildWireRoutes(edges, { measuredRoutes: true });
    notifyLayoutProgress(options.onProgress, { phase: 'layout.validate', detail: 'Validating routes' });
    const bounds=computeBoundsWithRoutes(nodes,edges,wireRoutes),extent=computeSafeLayoutExtent(bounds,margin);
    return finalizeLayoutGraph({...graph,nodes,edges,wireRoutes,width:extent.width,height:extent.height,layoutProvider:this.id,
      providerDiagnostics:result.phaseData.components.filter((component)=>!component.ranking.optimal).map((component)=>
        ({code:'ranking-iteration-limit',severity:'warning',phase:'p2',componentId:component.componentId,
          message:'Feasible ranks retained at the ELK iteration budget; optimum is not certified.',ranking:component.ranking})),
      layoutMetrics:{contractVersion:result.contractVersion,inputDigest:result.inputDigest,
        components:result.phaseData.components,placements:result.phaseData.placements,
        ...(result.phaseData.profile?{profile:result.phaseData.profile}:{})}});
  }
}
