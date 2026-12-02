import {requireOrderGroup,ORDER_GROUP_POLICY} from './order_group_contract.js';
import {preparePortGeometry} from './port_geometry.js';
import {prepareSelfLoops} from './self_loops.js';
import {measureLayerAlignment} from './layer_alignment.js';
// Forecast local alignment using the same fixed-port self-loop reservations as
// the pre-placement phase. No global coordinates or future graph are consumed.
export function forecastOrderGroupBands(graph,entries,{tolerance=ORDER_GROUP_POLICY.groupBandTolerance}={}){
  requireOrderGroup(graph.options.nodeNodeBetweenLayers>tolerance,'visual columns can merge across ranks');
  const ports=preparePortGeometry(graph);
  const measured=graph.selfLoops.length?prepareSelfLoops(ports):ports,{offsets}=measureLayerAlignment(measured);
  const members=new Set(entries.map(entry=>entry.nodeId)),bands=[];
  for(const layer of graph.layers){
    const ordered=layer.nodeIds.filter(id=>members.has(id)).toSorted((a,b)=>offsets.get(a)-offsets.get(b)||(a<b?-1:a>b?1:0));
    const bandById=new Map();let anchor=null,band=-1;
    for(const id of ordered){const offset=offsets.get(id);if(anchor===null||Math.abs(offset-anchor)>tolerance){anchor=offset;band++;}
      bandById.set(id,band);}
    for(let index=0;index<=band;index++)bands.push({index:bands.length,rank:layer.index,band:index,
      nodeIds:layer.nodeIds.filter(id=>bandById.get(id)===index)});
  }
  return {bands,offsets:[...offsets].toSorted(([a],[b])=>a<b?-1:a>b?1:0)};
}
