import { PhaseError,compareIds,checkCancelled } from './protocol.js';
import { SpatialHashIndex,RouteSegmentIndex } from '../spatialIndex.js';
import { getRouteSegments,nodeBox,orthogonalSegmentIntersectsBox,collinearSegmentsOverlap,
  parallelSegmentsOverlap,near,MINIMUM_FOREIGN_WIRE_SEPARATION } from '../orthogonalRouting.js';
import {ROUTE_VALIDATION_TOLERANCE} from './policy.js';

// Shared geometry predicates remain authoritative. Perpendicular crossings are
// a soft objective; foreign collinear/visibly parallel overlaps are hard errors.
export function validateRoutes(graph,{signal}={}){
  checkCancelled(signal);
  const tolerance=ROUTE_VALIDATION_TOLERANCE,index=new SpatialHashIndex();
  const horizontalRoutes = new RouteSegmentIndex(), verticalRoutes = new RouteSegmentIndex();
  const ports=new Map(graph.nodes.flatMap((node)=>node.ports.map((port)=>[port.id,{node,port}])));
  for(const node of graph.nodes){
    if(![node.x,node.y,node.width,node.height].every(Number.isFinite))throw new PhaseError('p5','non-finite-node',[node.id]);
    index.insert(node,nodeBox(node));
  }
  const anchored=(point,id)=>{const {node,port}=ports.get(id)??{};
    return node&&Math.abs(point.x-node.x-port.x-port.anchor.x)<tolerance&&Math.abs(point.y-node.y-port.y-port.anchor.y)<tolerance;};
  const accesses=(point,next,id)=>{const {port}=ports.get(id),delta=next.x-point.x;
    return Math.abs(next.y-point.y)<tolerance&&(port.side==='EAST'?delta>=-tolerance:delta<=tolerance);};
  for(const edge of stableEdges(graph.edges)){
    checkCancelled(signal);
    const points=edge.points;
    if(!points||points.length<2||!points.every((point)=>Number.isFinite(point.x)&&Number.isFinite(point.y)))throw new PhaseError('p5','invalid-route',[edge.id]);
    if(!anchored(points[0],edge.sourcePortId)||!anchored(points.at(-1),edge.targetPortId))throw new PhaseError('p5','detached-route',[edge.id]);
    if(!accesses(points[0],points[1],edge.sourcePortId)||!accesses(points.at(-1),points.at(-2),edge.targetPortId))throw new PhaseError('p5','wrong-port-access',[edge.id]);
    for(const segment of getRouteSegments(points,edge.physicalNetId,edge.physicalNetId)){
      segment.edgeId=edge.id;
      const {start,end}=segment;
      if(Math.abs(start.x-end.x)>tolerance&&Math.abs(start.y-end.y)>tolerance)throw new PhaseError('p5','non-orthogonal-route',[edge.id]);
      const box={left:Math.min(start.x,end.x),right:Math.max(start.x,end.x),top:Math.min(start.y,end.y),bottom:Math.max(start.y,end.y)};
      for(const node of index.query(box)){
        if(orthogonalSegmentIntersectsBox(start,end,nodeBox(node,-tolerance)))throw new PhaseError('p5','node-intersection',[edge.id,node.id]);
      }
      const padding=MINIMUM_FOREIGN_WIRE_SEPARATION;
      const padded = {left:box.left-padding,right:box.right+padding,top:box.top-padding,bottom:box.bottom+padding};
      const overlaps = (other) => collinearSegmentsOverlap(segment,other) || parallelSegmentsOverlap(segment,other);
      // Crossings between perpendicular wires are legal. Short segments can
      // satisfy both shared orientation predicates, so index them in both.
      const horizontal = near(start.y, end.y), vertical = near(start.x, end.x);
      if (horizontal && horizontalRoutes.countForeignBox(padded,edge.physicalNetId,overlaps,1) ||
          vertical && verticalRoutes.countForeignBox(padded,edge.physicalNetId,overlaps,1)) {
        // The success path retains its bounded count query. On failure use
        // the same box candidates: a short vertical segment can be stored in
        // an index's horizontal buckets while satisfying both predicates.
        const candidates=[
          ...(horizontal ? horizontalRoutes.queryBox(padded) : []),
          ...(vertical ? verticalRoutes.queryBox(padded) : [])
        ];
        let conflictingSegment;
        for(const other of candidates){
          if(other.netGroupKey===edge.physicalNetId||!overlaps(other))continue;
          if(!conflictingSegment||compareSegments(other,conflictingSegment)<0)conflictingSegment=other;
        }
        const pair=[segment,conflictingSegment].sort((a,b)=>compareIds(a.edgeId,b.edgeId));
        const otherEdge=graph.edges.find(({id})=>id===conflictingSegment.edgeId);
        const sharedPort=edge.sourcePortId===otherEdge.sourcePortId?'source'
          :edge.targetPortId===otherEdge.targetPortId?'target'
            :edge.sourcePortId===otherEdge.targetPortId||edge.targetPortId===otherEdge.sourcePortId?'cross':'none';
        const detail=`sharedPort=${sharedPort};segments=${JSON.stringify(pair.map(({start,end})=>[start.x,start.y,end.x,end.y]))}`;
        throw new PhaseError('p5','foreign-wire-overlap',pair.map(({edgeId})=>edgeId),detail);
      }
      Object.freeze(segment);
      if (horizontal) horizontalRoutes.push(segment);
      if (vertical) verticalRoutes.push(segment);
    }
  }
  return graph;
}

function stableEdges(edges){
  for(let index=1;index<edges.length;index++){
    if(compareIds(edges[index-1].id,edges[index].id)>0)
      return [...edges].sort((left,right)=>compareIds(left.id,right.id));
  }
  return edges;
}

function compareSegments(left,right){
  return compareIds(left.edgeId,right.edgeId)
    ||compareIds(left.start.x,right.start.x)||compareIds(left.start.y,right.start.y)
    ||compareIds(left.end.x,right.end.x)||compareIds(left.end.y,right.end.y);
}
