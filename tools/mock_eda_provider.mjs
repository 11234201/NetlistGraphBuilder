import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { normalizeProviderRequest, normalizeProviderResult, normalizeProviderEvent,
  PROVIDER_PROTOCOL, PROVIDER_ERROR_CODES, PROVIDER_LIMITS } from "../src/contracts/data_provider.js";
import { readProviderToken } from "./provider_proxy.mjs";
import { createTerminalLog } from "./terminal_log.mjs";
import { normalizeSnapshotExtensionRequest, normalizeSnapshotExtensionResult, PROVIDER_SNAPSHOT_EXTENSION_METHODS } from "../src/contracts/provider_snapshot_extension.js";
import { createMockMappingModule } from "./mock_provider_mapping_fixture.mjs";
import { createMockSnapshotExtension } from "./mock_provider_snapshots.mjs";

const identity=(canonicalId,escaped=false)=>({canonicalId,displayName:escaped?`\\${canonicalId} `:canonicalId,escaped});
const range=(width)=>width===1?null:{msb:width-1,lsb:0};
const span=(signalId,left,right=left)=>({signalId,left,right});
const reference=(canonicalId,signalSpan=null,escaped=false)=>({kind:"reference",...identity(canonicalId,escaped),signalSpan});
const pin=(name,direction,width=1)=>({...identity(name),direction,range:range(width)});
const declaration=(name,width=1,escaped=false)=>({...identity(name,escaped),range:range(width),signalSpan:width===1?null:span(name,width-1,0)});
const ref=(kind,canonicalId,moduleName,occurrencePath=[],escaped=false)=>({...identity(canonicalId,escaped),kind,moduleName,occurrencePath,signalSpan:null});
const binding=(width,drive)=>[{...identity("WIDTH"),value:width},...(drive===undefined?[]:[{...identity("DRIVE"),value:drive}])];
const error=(code,message)=>Object.assign(new Error(message),{code});
const designId="mock-chip";
export const MOCK_INVALID_JSON_SENTINEL="NGB_MOCK_PRIVATE_RESPONSE_BODY";

function cell(name,type="BUF",width=1,extra={}) {
  return {...identity(name),type,isHinst:false,moduleName:null,parameterBinding:[],pins:[pin("A","input",width),pin("Y","output",width)],...extra};
}
function moduleGraph(name,revision,ports,nets,cells,connections,assigns=[],parameterBinding=[]) {
  return normalizeProviderResult("design.getModuleGraph",{...identity(name),designId,sourceRevision:revision,occurrencePath:[],parameterBinding,
    ports,nets,cells,connections,assigns,diagnostics:[]});
}
function connection(cellId,pinId,signal) { return {cellId,pinId,signal}; }

export function createMockDesign(revision=1,largeNodeCount=2101,{nestedHierarchy=false}={}) {
  if(![1,2].includes(revision)||!Number.isInteger(largeNodeCount)||largeNodeCount<1||largeNodeCount>10000)
    throw error("BUDGET_EXCEEDED","Mock design dimensions exceed their budget");
  const topPorts=[{...declaration("a",8),direction:"input"},{...declaration("y",8),direction:"output"}];
  const topNets=[declaration("a",8),declaration("y",8),declaration("middle",8),declaration("route/net[0]",1,true)];
  const childInstance=(name,drive)=>cell(name,"child",8,{isHinst:true,moduleName:"child",parameterBinding:binding(8,drive)});
  const topCells=[childInstance("u0",1),childInstance("u1",2),cell("control/u[0]","UNKNOWN_IP",1,{
    ...identity("control/u[0]",true),blackbox:true,pins:[pin("A","input"),pin("Y","output"),pin("UNUSED","unknown")]})];
  const topConnections=[connection("u0","A",reference("a")),connection("u0","Y",reference("middle")),
    connection("u1","A",{kind:"concat",items:[{kind:"constant",bits:"0"},reference("middle",span("middle",6,0))]}),
    connection("u1","Y",reference("y")),connection("control/u[0]","A",reference("route/net[0]",null,true)),
    connection("control/u[0]","Y",null),connection("control/u[0]","UNUSED",null)];
  const top=moduleGraph("top",revision,topPorts,topNets,topCells,topConnections,[{...identity("route_alias"),
    lhs:reference("route/net[0]",null,true),rhs:reference("a",span("a",0))}]);
  const child=moduleGraph("child",revision,[{...declaration("A",8),direction:"input"},{...declaration("Y",8),direction:"output"}],
    [declaration("A",8),declaration("Y",8),declaration("internal",8),declaration("status[3:0]",1,true)],
    [cell("buf0","OP_BUF",8),cell("buf1",revision===1?"OP_BUF":"OP_NOT",8)],
    [connection("buf0","A",reference("A")),connection("buf0","Y",reference("internal")),
      connection("buf1","A",reference("internal")),connection("buf1","Y",reference("Y"))],
    [{...identity("status_alias"),lhs:reference("status[3:0]",null,true),rhs:reference("A",span("A",0))}],binding(8,1));
  const largeCells=[],largeConnections=[],largeNets=[declaration("a"),declaration("y")];
  for(let index=0;index<largeNodeCount;index++) {
    const name="buf"+index,input=index===0?"a":"n"+(index-1),output=index===largeNodeCount-1?"y":"n"+index;
    if(index<largeNodeCount-1)largeNets.push(declaration(output));
    largeCells.push(cell(name,revision===2&&index===0?"INV":"BUF"));
    largeConnections.push(connection(name,"A",reference(input)),connection(name,"Y",reference(output)));
  }
  const large=moduleGraph("large",revision,[{...declaration("a"),direction:"input"},{...declaration("y"),direction:"output"}],largeNets,largeCells,largeConnections);
  const result=new Map([["top",top],["child",child],["large",large]]);
  if(nestedHierarchy){
    const nested=cell("nested/u[0]","leaf",8,{...identity("nested/u[0]",true),isHinst:true,moduleName:"leaf"});
    result.set("child",normalizeProviderResult("design.getModuleGraph",{...child,nets:[...child.nets,declaration("tail_out",8)],
      cells:[...child.cells,cell("tail","OP_BUF",8),nested],
      connections:[...child.connections,connection("tail","A",reference("internal")),connection("tail","Y",reference("tail_out")),
        connection(nested.canonicalId,"A",reference("A")),connection(nested.canonicalId,"Y",null)]}));
    result.set("leaf",moduleGraph("leaf",revision,[{...declaration("A",8),direction:"input"},{...declaration("Y",8),direction:"output"}],
      [declaration("A",8),declaration("Y",8)],[cell("leafbuf","OP_BUF",8)],
      [connection("leafbuf","A",reference("A")),connection("leafbuf","Y",reference("Y"))]));
  }
  return result;
}

function selectedGraph(graph,selected) {
  const cells=graph.cells.filter(item=>selected.has("cell:"+item.canonicalId)),ports=graph.ports.filter(item=>selected.has("port:"+item.canonicalId));
  const cellIds=new Set(cells.map(item=>item.canonicalId));
  return {...graph,cells,ports,connections:graph.connections.filter(item=>cellIds.has(item.cellId))};
}

// Flatten only a requested trace candidate, preserving source snapshots. Port
// bindings are composed as structural signals, including bit slices/concats.
export function flattenMockHierarchy(root,models){
  const result={...root,nets:[],cells:[],connections:[],assigns:[]},declarations=new Map(),aliases=new Map();
  const sourceRef=(kind,item,module,occurrencePath)=>({kind,canonicalId:item.canonicalId,displayName:item.displayName,
    escaped:item.escaped,moduleName:module.canonicalId,occurrencePath:[...occurrencePath],signalSpan:null});
  function addNet(value){if(!declarations.has(value.canonicalId)){declarations.set(value.canonicalId,value);result.nets.push(value);}}
  function bits(signal){
    if(signal.kind==="constant")return [...signal.bits].map(value=>({kind:"constant",bits:value}));
    if(signal.kind==="concat")return signal.items.flatMap(bits);
    if(signal.kind==="repeat")return Array.from({length:signal.count},()=>bits(signal.item)).flat();
    const declared=declarations.get(signal.canonicalId),selected=signal.signalSpan||declared?.range&&{left:declared.range.msb,right:declared.range.lsb};
    if(!selected)return [signal];const step=selected.left<=selected.right?1:-1,values=[];
    for(let bit=selected.left;bit!==selected.right+step;bit+=step)values.push({...signal,signalSpan:span(signal.canonicalId,bit)});
    return values;
  }
  function visit(module,prefix,bindings,ancestors,occurrencePath){
    if(ancestors.length>8||result.cells.length>10000)throw error("BUDGET_EXCEEDED","Hierarchy trace expansion budget reached");
    const ports=new Map(module.ports.map(port=>[port.canonicalId,port]));
    const qualify=(name,escaped)=>({...identity(prefix+name,Boolean(prefix)||escaped),displayName:prefix+name});
    for(const net of [...module.nets,...module.ports])if(!bindings.get(net.canonicalId)){
      const name=prefix+net.canonicalId;addNet({...declaration(name,1,Boolean(prefix)||net.escaped),...qualify(net.canonicalId,net.escaped),range:net.range,
        signalSpan:net.range?span(name,net.range.msb,net.range.lsb):null,
        ...(prefix&&{sourceRef:sourceRef("net",net,module,occurrencePath)})});
    }
    function transform(signal){
      if(!signal)return null;
      if(signal.kind==="concat")return {...signal,items:signal.items.map(transform)};
      if(signal.kind==="repeat")return {...signal,item:transform(signal.item)};
      if(signal.kind==="constant")return signal;
      const bound=bindings.get(signal.canonicalId);
      if(bound){
        if(!signal.signalSpan)return bound;
        const port=ports.get(signal.canonicalId),ordered=bits(bound),indices=[],selected=signal.signalSpan;
        const step=selected.left<=selected.right?1:-1;
        for(let index=selected.left;index!==selected.right+step;index+=step){const offset=port.range.msb>=port.range.lsb?port.range.msb-index:index-port.range.msb;
          if(!ordered[offset])throw error("BUDGET_EXCEEDED","Port binding width is unavailable");indices.push(ordered[offset]);}
        return indices.length===1?indices[0]:{kind:"concat",items:indices};
      }
      const name=prefix+signal.canonicalId;
      return {...signal,...qualify(signal.canonicalId,signal.escaped),signalSpan:signal.signalSpan?{...signal.signalSpan,signalId:name}:null};
    }
    const byCell=new Map();for(const item of module.connections){if(!byCell.has(item.cellId))byCell.set(item.cellId,[]);byCell.get(item.cellId).push(item);}
    for(const item of module.cells){
      const child=item.isHinst&&models.get(item.moduleName),name=prefix+item.canonicalId;
      if(child&&!ancestors.includes(item.moduleName)){
        const nextBindings=new Map((byCell.get(item.canonicalId)||[]).map(connection=>[connection.pinId,transform(connection.signal)]));
        for(const [pinId,signal]of nextBindings)if(signal)aliases.set("port:"+name+"/"+pinId,{signal,range:child.ports.find(port=>port.canonicalId===pinId)?.range});
        const start=result.cells.length;visit(child,name+"/",nextBindings,[...ancestors,item.moduleName],[...occurrencePath,item.canonicalId]);
        aliases.set("cell:"+name,result.cells.slice(start).map(cell=>"cell:"+cell.canonicalId));
      }else{
        result.cells.push({...item,...qualify(item.canonicalId,item.escaped),sourceRef:sourceRef("cell",item,module,occurrencePath)});
        for(const connection of byCell.get(item.canonicalId)||[])result.connections.push({...connection,cellId:name,signal:transform(connection.signal)});
      }
    }
    for(const assign of module.assigns)result.assigns.push({...assign,...qualify(assign.canonicalId,assign.escaped),lhs:transform(assign.lhs),rhs:transform(assign.rhs)});
  }
  visit(root,"",new Map(),[root.canonicalId],[...root.occurrencePath]);
  return {module:normalizeProviderResult("design.getModuleGraph",result),aliases};
}

// Trace exact signal bits through bitwise cells; opaque cells remain conservative.
// Objects are counted once even when several bit lanes cross the same cell.
export function traceMockSubgraph(graph,params,aliases=new Map(),projectModule=module=>module) {
  const forward=new Map(),reverse=new Map(),visible=new Map(),cellKeys=new Map(),portKeys=new Map();
  const declarations=new Map([...graph.nets,...graph.ports].map(item=>[item.canonicalId,item]));
  const cellRecords=new Map(graph.cells.map(item=>[item.canonicalId,item]));
  const cachedBits=new WeakMap();let indexedBits=0;
  const bitKey=(name,index)=>"net:"+JSON.stringify([name,index]);
  function signalBits(signal){
    if(!signal)return [];if(cachedBits.has(signal))return cachedBits.get(signal);
    let result;
    if(signal.kind==="constant")result=[...signal.bits].map(()=>null);
    else if(signal.kind==="concat")result=signal.items.flatMap(signalBits);
    else if(signal.kind==="repeat")result=Array.from({length:signal.count},()=>signalBits(signal.item)).flat();
    else{
      const declaration=declarations.get(signal.canonicalId);if(!declaration)throw error("OBJECT_NOT_FOUND","Trace signal is unavailable");
      const selected=signal.signalSpan||declaration.range&&{left:declaration.range.msb,right:declaration.range.lsb};
      if(!selected)result=[bitKey(signal.canonicalId,null)];
      else{
        if(!declaration.range||Math.min(selected.left,selected.right)<Math.min(declaration.range.msb,declaration.range.lsb)||Math.max(selected.left,selected.right)>Math.max(declaration.range.msb,declaration.range.lsb))
          throw error("OBJECT_NOT_FOUND","Trace signal span is unavailable");
        result=[];const step=selected.left<=selected.right?1:-1;
        for(let index=selected.left;index!==selected.right+step;index+=step)result.push(bitKey(signal.canonicalId,index));
      }
    }
    indexedBits+=result.length;if(indexedBits>200000)throw error("BUDGET_EXCEEDED","Trace signal index budget reached");cachedBits.set(signal,result);return result;
  }
  function link(from,to){if(from===null||to===null)return;if(!forward.has(from))forward.set(from,new Set());forward.get(from).add(to);
    if(!reverse.has(to))reverse.set(to,new Set());reverse.get(to).add(from);}
  for(const port of graph.ports){const nets=signalBits(reference(port.canonicalId,null,port.escaped)),keys=nets.map((_,index)=>"port-bit:"+JSON.stringify([port.canonicalId,index]));
    portKeys.set(port.canonicalId,keys);keys.forEach((key,index)=>{visible.set(key,"port:"+port.canonicalId);
      if(port.direction!=="output")link(key,nets[index]);if(port.direction!=="input")link(nets[index],key);});}
  const byCell=new Map();for(const item of graph.connections){if(!byCell.has(item.cellId))byCell.set(item.cellId,new Map());byCell.get(item.cellId).set(item.pinId,item.signal);}
  for(const item of graph.cells){
    const connections=byCell.get(item.canonicalId)||new Map(),inputs=signalBits(connections.get("A")),outputs=signalBits(connections.get("Y"));
    if(!item.isHinst&&["BUF","INV","OP_BUF","OP_NOT"].includes(item.type)&&inputs.length&&inputs.length===outputs.length){
      const keys=inputs.map((_,index)=>"cell-bit:"+JSON.stringify([item.canonicalId,index]));cellKeys.set(item.canonicalId,keys);
      keys.forEach((key,index)=>{visible.set(key,"cell:"+item.canonicalId);link(inputs[index],key);link(key,outputs[index]);});
    }else{
      const key="cell:"+item.canonicalId;cellKeys.set(item.canonicalId,[key]);visible.set(key,key);
      for(const pin of item.pins)for(const net of signalBits(connections.get(pin.canonicalId))){if(pin.direction!=="input")link(key,net);if(pin.direction!=="output")link(net,key);}
    }
  }
  for(const assign of graph.assigns){const from=signalBits(assign.rhs),to=signalBits(assign.lhs);for(let index=0;index<Math.min(from.length,to.length);index++)link(from[from.length-1-index],to[to.length-1-index]);}
  function boundKeys(bound,value){const values=signalBits(bound.signal);if(!value.signalSpan||!values.length)return values.filter(item=>item!==null);
    const selected=value.signalSpan,result=[],step=selected.left<=selected.right?1:-1;
    if(!bound.range)throw error("OBJECT_NOT_FOUND","Trace port span is unavailable");
    for(let index=selected.left;index!==selected.right+step;index+=step){const offset=bound.range.msb>=bound.range.lsb?bound.range.msb-index:index-bound.range.msb;
      if(offset<0||offset>=values.length)throw error("OBJECT_NOT_FOUND","Trace port span is unavailable");if(values[offset]!==null)result.push(values[offset]);}return result;}
  function keys(value){if(params.occurrencePath.some((part,index)=>value.occurrencePath[index]!==part))throw error("OBJECT_NOT_FOUND","Trace endpoint belongs to another occurrence");
    if(["net","port"].includes(value.kind)&&value.signalSpan&&value.signalSpan.signalId!==value.canonicalId)throw error("OBJECT_NOT_FOUND","Trace span belongs to another signal");
    const relative=value.occurrencePath.slice(params.occurrencePath.length).join("/"),name=(relative?relative+"/":"")+value.canonicalId;
    if(value.kind==="pin"&&value.terminalId&&aliases.has("port:"+name+"/"+value.terminalId))return boundKeys(aliases.get("port:"+name+"/"+value.terminalId),value);
    if(value.kind==="pin"&&value.terminalId&&cellRecords.has(name)){
      const pin=cellRecords.get(name).pins.find(item=>item.canonicalId===value.terminalId);if(!pin)throw error("OBJECT_NOT_FOUND","Trace pin is unavailable");
      return boundKeys({signal:byCell.get(name)?.get(value.terminalId),range:pin.range},value);
    }
    const result=(value.kind==="pin"?"cell":value.kind)+":"+name;
    if(aliases.has(result)){const bound=aliases.get(result);return Array.isArray(bound)?bound.flatMap(item=>cellKeys.get(item.slice(5))||[]):boundKeys(bound,value);}
    if(value.kind==="net")return signalBits(reference(name,value.signalSpan&&{...value.signalSpan,signalId:name},value.escaped)).filter(item=>item!==null);
    if(value.kind==="port"&&portKeys.has(name)){
      if(!value.signalSpan)return portKeys.get(name);const declaration=declarations.get(name),all=signalBits(reference(name)),selected=new Set(signalBits(reference(name,value.signalSpan)));
      if(!declaration.range)throw error("OBJECT_NOT_FOUND","Trace port span is unavailable");return portKeys.get(name).filter((_,index)=>selected.has(all[index]));
    }
    if(cellKeys.has(name))return cellKeys.get(name);throw error("OBJECT_NOT_FOUND","Trace endpoint is unavailable");}
  const selected=new Set(),budget=params.maxNodes,workBudget=Math.min(PROVIDER_LIMITS.maxObjects*4,budget*16+128);
  let work=0,truncated=false,assigns=graph.assigns;
  function add(value){const object=visible.get(value);if(!object||selected.has(object))return true;if(selected.size>=budget){truncated=true;return false;}selected.add(object);return true;}
  function walk(roots,adjacency,depth){const queue=roots.map(value=>[value,0]),seen=new Map();
    for(let cursor=0;cursor<queue.length;cursor++){
      if(++work>workBudget){truncated=true;break;}const [current,distance]=queue[cursor];
      if((seen.get(current)??Infinity)<=distance||distance>depth)continue;seen.set(current,distance);if(!add(current))continue;
      for(const next of adjacency.get(current)||[]){const nextDepth=distance+(visible.has(next)?1:0);if(nextDepth<=depth)queue.push([next,nextDepth]);}
    }
  }
  const rootRefs=params.queryKind==="cone"?params.roots:params.starts;
  if(params.queryKind==="cone"){
    const roots=params.roots.flatMap(keys);roots.forEach(add);walk(roots,reverse,params.faninDepth);walk(roots,forward,params.fanoutDepth);
  }else{
    const starts=params.starts.flatMap(keys),ends=new Set(params.ends.flatMap(keys));
    const checkpoints=(params.through||[]).map(value=>new Set(keys(value))),queue=[],parent=new Map();let found;
    const advance=(vertex,phase)=>{while(phase<checkpoints.length&&checkpoints[phase].has(vertex))phase++;return phase;};
    const enqueue=(vertex,phase,previous)=>{
      const nextPhase=advance(vertex,phase),state=JSON.stringify([vertex,nextPhase]);
      if(parent.has(state))return;
      if(parent.size>=workBudget){truncated=true;return;}
      parent.set(state,{vertex,previous});queue.push({vertex,phase:nextPhase,state});
    };
    for(const start of starts)enqueue(start,0,null);
    for(let cursor=0;cursor<queue.length;cursor++){
      if(++work>workBudget){truncated=true;break;}const current=queue[cursor];
      if(current.phase===checkpoints.length&&ends.has(current.vertex)){found=current.state;break;}
      for(const next of forward.get(current.vertex)||[])enqueue(next,current.phase,current.state);
    }
    const path=[];while(found!==undefined&&found!==null){const current=parent.get(found);path.push(current.vertex);found=current.previous;}
    for(const value of path.reverse())if(!add(value))break;
    // Unrelated aliases would turn a legitimate empty path into a nonempty ROI.
    const links=new Set(path.slice(1).map((vertex,index)=>JSON.stringify([path[index],vertex])));
    assigns=graph.assigns.filter(assign=>{
      const from=signalBits(assign.rhs),to=signalBits(assign.lhs);
      for(let index=1;index<=Math.min(from.length,to.length);index++){
        if(links.has(JSON.stringify([from.at(-index),to.at(-index)])))return true;
      }
      return false;
    });
  }
  return normalizeProviderResult("design.traceSubgraph",{designId:graph.designId,sourceRevision:graph.sourceRevision,module:projectModule(selectedGraph({...graph,assigns},selected)),
    ...(graph.rootModuleName!==undefined&&{rootModuleName:graph.rootModuleName}),
    boundaries:truncated?[{objectRef:rootRefs[0],reason:"budget"}]:[],truncated});
}

export function createMockEdaProvider({token,largeNodeCount=2101,hierarchyPageSize=100,nestedHierarchy=false,mappingFixture=false,testControls=false,log,adapter}={}) {
  if(typeof token!=="string"||!/^[\x21-\x7e]{1,4096}$/.test(token))throw error("PROVIDER_UNAUTHORIZED","A bounded mock provider token is required");
  if(!Number.isInteger(hierarchyPageSize)||hierarchyPageSize<1||hierarchyPageSize>100)throw error("BUDGET_EXCEEDED","Mock hierarchy page size exceeds its budget");
  if(typeof nestedHierarchy!=="boolean")throw error("BUDGET_EXCEEDED","Mock nested hierarchy flag must be boolean");
  if(typeof mappingFixture!=="boolean")throw error("BUDGET_EXCEEDED","Mock mapping fixture flag must be boolean");
  const snapshots=adapter ? new Map() : new Map([[1,createMockDesign(1,largeNodeCount,{nestedHierarchy})],[2,createMockDesign(2,largeNodeCount,{nestedHierarchy})]]);
  const jobs=new Map(),clients=new Set(),events=[];
  const requests=[];
  let revision=1,eventId=0,mode="normal",modeMethod=null,delayMs=1000,closed=false;
  if(mappingFixture)for(const [sourceRevision,model] of snapshots)model.set("mapping_top",createMockMappingModule(sourceRevision));
  const snapshotExtension=adapter ? null : createMockSnapshotExtension({snapshots,currentRevision:()=>revision,enabled:mappingFixture});
  const isExtension=method=>PROVIDER_SNAPSHOT_EXTENSION_METHODS.includes(method);
  const normalizeResult=(method,result)=>isExtension(method)?normalizeSnapshotExtensionResult(method,result):normalizeProviderResult(method,result);
  function record(original,method){try{const details={operation:"provider.mock.request",code:original.code||"provider.mock.failed",method};
    if(original.code==="PROVIDER_BUSY"&&log?.write)log.write("warning","provider.mock.busy","Mock synthesis pass is busy",{...details,error:original});
    else log?.error("provider.mock.failed",original,details);}catch{}}
  function send(res,status,value){if(res.destroyed)return;const text=JSON.stringify(value);res.writeHead(status,{"content-type":"application/json","content-length":Buffer.byteLength(text),"cache-control":"no-store","connection":"close"});res.end(text);}
  function authorized(req){const supplied=Buffer.from(req.headers.authorization||""),expected=Buffer.from("Bearer "+token);
    return ["127.0.0.1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress)&&supplied.length===expected.length&&timingSafeEqual(supplied,expected);}
  function modules(params){if(params.designId!==designId)throw error("OBJECT_NOT_FOUND","Design is unavailable");
    if(params.revision>revision||!snapshots.has(params.revision))throw error("STALE_REVISION","Requested revision is unavailable");return snapshots.get(params.revision);}
  function graph(params){const model=modules(params),value=model.get(params.moduleName);if(!value)throw error("OBJECT_NOT_FOUND","Module is unavailable");
    let parameterBinding=value.parameterBinding,instance;
    if(params.occurrencePath.length||params.rootModuleName!==undefined){let current=model.get(params.rootModuleName||"top");for(const name of params.occurrencePath){instance=current?.cells.find(cell=>cell.isHinst&&cell.canonicalId===name);current=instance&&model.get(instance.moduleName);}
      if(current?.canonicalId!==params.moduleName)throw error("OBJECT_NOT_FOUND","Module occurrence is unavailable");}
    if(instance)parameterBinding=[...new Map([...value.parameterBinding,...instance.parameterBinding].map(item=>[item.canonicalId,item])).values()];
    return {...value,parameterBinding,occurrencePath:params.occurrencePath,...(params.rootModuleName!==undefined&&{rootModuleName:params.rootModuleName})};}
  async function dispatch(method,params,signal){
    if(method==="design.cancelRequest"){const active=jobs.get(JSON.stringify(params.requestId));active?.abort();return {cancelled:Boolean(active)};}
    if(modeMethod===null||modeMethod===method){
      if(mode==="busy")throw error("PROVIDER_BUSY","Mock synthesis pass holds a write lock");
      if(mode==="changed-catalogue"&&method==="design.listRevisions"){
        const page=snapshotExtension.dispatch(method,{...params,limit:1});
        return params.cursor===null?page:{...page,currentRevision:page.currentRevision+1};
      }
      if(mode==="slow")await new Promise((resolve,reject)=>{const timer=setTimeout(done,delayMs);
        function done(){signal?.removeEventListener("abort",stop);resolve();}function stop(){clearTimeout(timer);reject(error("CANCELLED","Mock request cancelled"));}
        if(signal?.aborted)stop();else signal?.addEventListener("abort",stop,{once:true});});
    }
    if(adapter)return adapter.dispatch(method,params,signal);
    switch(method){
      case "design.listRevisions":case "design.getRevisionMapping":return snapshotExtension.dispatch(method,params);
      case "provider.getCapabilities":return {protocol:PROVIDER_PROTOCOL,protocolVersion:"1.0",providerName:"NGB Mock EDA",readOnly:true,
        capabilities:["hierarchy","moduleGraph","traceCone","tracePath","traceOrderedPath","timing","revisionEvents","cancel",...(mappingFixture?["revisionSnapshots","cellMapping"]:[])],limits:{maxNodes:50000,maxDepth:64,maxResponseBytes:32*1024*1024},
        timingContexts:[{corner:"slow",mode:"functional",unit:"ns"}]};
      case "design.getInfo":return snapshotExtension.info();
      case "design.getModuleGraph":{const value=graph(params);if(params.includeLeafCells)return value;
        const cells=value.cells.filter(item=>item.isHinst),ids=new Set(cells.map(item=>item.canonicalId));return {...value,cells,connections:value.connections.filter(item=>ids.has(item.cellId))};}
      case "design.getHierarchy":{
        const model=modules(params);let parent=model.get(params.rootModuleName||"top");
        for(const name of params.parentOccurrencePath){const item=parent?.cells.find(cell=>cell.canonicalId===name&&cell.isHinst);parent=item&&model.get(item.moduleName);}
        if(!parent)throw error("OBJECT_NOT_FOUND","Hierarchy occurrence is unavailable");
        const rows=[],queue=[{module:parent,path:params.parentOccurrencePath,depth:0,ancestors:[]}];
        for(let cursor=0;cursor<queue.length&&rows.length<10000;cursor++)for(const item of queue[cursor].module.cells.filter(cell=>cell.isHinst)){
          const entry=queue[cursor],child=model.get(item.moduleName),canonicalPath=[...entry.path,item.canonicalId],isCycle=entry.ancestors.includes(item.moduleName);
          rows.push({...identity(item.canonicalId,item.escaped),moduleName:item.moduleName,canonicalPath,childCount:child?.cells.filter(cell=>cell.isHinst).length||0,
            leafCount:child?.cells.filter(cell=>!cell.isHinst).length||0,isCycle,parameterBinding:item.parameterBinding});
          if(child&&!isCycle&&entry.depth+1<params.depth)queue.push({module:child,path:canonicalPath,depth:entry.depth+1,ancestors:[...entry.ancestors,item.moduleName]});
        }
        const offset=params.cursor===null?0:Number(params.cursor);if(!Number.isSafeInteger(offset)||offset<0||offset>rows.length)throw error("OBJECT_NOT_FOUND","Hierarchy cursor is unavailable");
        const nodes=rows.slice(offset,offset+Math.min(params.limit,hierarchyPageSize)),next=offset+nodes.length;return {designId,sourceRevision:params.revision,
          ...(params.rootModuleName!==undefined&&{rootModuleName:params.rootModuleName}),nodes,truncated:next<rows.length,nextCursor:next<rows.length?String(next):null};
      }
      case "design.traceSubgraph":{const value=graph(params);if(!params.crossHierarchy)return traceMockSubgraph(value,params);
        const expanded=flattenMockHierarchy(value,modules(params));return traceMockSubgraph(expanded.module,params,expanded.aliases);}
      case "timing.getOverlay":{const value=graph(params),objectRef={...ref("pin",value.cells[0].canonicalId,params.moduleName,params.occurrencePath),terminalId:"Y"},slack=params.revision===1?-0.12:0.04;
        const start=value.ports.find(item=>item.direction==="input"),end=value.ports.find(item=>item.direction==="output"),startRef=ref("port",start.canonicalId,params.moduleName,params.occurrencePath),endRef=ref("port",end.canonicalId,params.moduleName,params.occurrencePath);
        const points=[{objectRef:startRef,arrival:0},{objectRef,arrival:0.75},{objectRef:endRef,arrival:1.5}];
        return {designId,sourceRevision:params.revision,moduleName:params.moduleName,occurrencePath:params.occurrencePath,staRunId:"mock-sta-"+params.revision,
          ...(params.rootModuleName!==undefined&&{rootModuleName:params.rootModuleName}),
          corner:params.corner,mode:params.mode,unit:"ns",records:[{objectRef,slack,arrival:1.5}],paths:[{...identity("critical-path"),start:startRef,end:endRef,slack,points}]};}
      case "events.subscribe":if(params.designId!==designId)throw error("OBJECT_NOT_FOUND","Design is unavailable");
        if(params.sinceRevision>revision)throw error("STALE_REVISION","Requested event revision is unavailable");return {subscribed:true,designId,sourceRevision:revision};
      default:throw error("OBJECT_NOT_FOUND","Provider method is unavailable");
    }
  }
  const frame=event=>`id: ${event.eventId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  function publish(value){
    const event=normalizeProviderEvent({...value,eventId:++eventId});
    events.push(event);if(events.length>128)events.shift();
    for(const client of clients)if(!client.res.write(frame(event)))client.res.destroy();
  }
  adapter?.subscribe(publish);
  function advance(){
    if(adapter)return adapter.advanceRevision();
    if(revision===2)return revision;
    revision=2;
    publish({type:"revision.changed",designId,newRevision:revision,changeSummary:"Mock ECO updated buffer functions",cellMappingAvailable:mappingFixture});
    return revision;
  }
  async function read(req){const parts=[];let size=0;for await(const part of req){size+=part.length;if(size>1024*1024)throw error("BUDGET_EXCEEDED","Mock request body exceeds budget");parts.push(part);}
    try{return JSON.parse(Buffer.concat(parts).toString("utf8"));}catch(original){
      throw Object.assign(error("INVALID_JSON","Malformed mock provider JSON"),{cause:{name:original.name,message:"Malformed JSON",stack:original.stack?.split("\n").slice(1).join("\n")}});}}
  const server=createServer({requestTimeout:15000,headersTimeout:15000,connectionsCheckingInterval:1000,maxHeaderSize:16384},async(req,res)=>{
    let active,activeKey,id=null,method;
    try{
      if(!authorized(req)){record(error("PROVIDER_UNAUTHORIZED","Mock provider requires authentication"));send(res,401,{error:{code:"PROVIDER_UNAUTHORIZED",message:"Mock provider requires authentication"}});return;}
      if(closed){send(res,503,{error:{code:"PROVIDER_BUSY",message:"Mock provider is closing"}});return;}
      if(req.method==="GET"&&req.url==="/events"){
        const raw=req.headers["last-event-id"],last=raw===undefined?eventId:Number(raw);
        if(raw!==undefined&&!/^[0-9]{1,16}$/.test(raw)||!Number.isSafeInteger(last)||last<0||last>eventId)throw error("OBJECT_NOT_FOUND","Invalid event cursor");
        if(clients.size>=8)throw error("PROVIDER_BUSY","Mock event subscriber budget reached");
        res.useChunkedEncodingByDefault=false;res.writeHead(200,{"content-type":"text/event-stream","connection":"close","cache-control":"no-store"});res.flushHeaders();
        const client={res,timer:setInterval(()=>res.write(": heartbeat\n\n"),1000)};client.timer.unref();clients.add(client);
        res.on("close",()=>{clearInterval(client.timer);clients.delete(client);});res.on("error",()=>res.destroy());
        for(const event of events)if(event.eventId>last)res.write(frame(event));return;
      }
      if(req.method==="POST"&&req.url==="/test/control"&&testControls){
        const control=await read(req);
        if(control.action==="advance-revision")advance();
        else if(control.action==="mode"&&["normal","busy","slow","http-500","invalid-json","changed-catalogue"].includes(control.mode)){
          mode=control.mode;modeMethod=typeof control.method==="string"?control.method:null;
          if(control.delayMs!==undefined){if(!Number.isInteger(control.delayMs)||control.delayMs<1||control.delayMs>30000)throw error("BUDGET_EXCEEDED","Invalid mock delay");delayMs=control.delayMs;}
        }else throw error("OBJECT_NOT_FOUND","Unknown mock test control");
        send(res,200,{sourceRevision:revision,mode});return;
      }
      if(req.method!=="POST"||req.url!=="/rpc"){send(res,404,{error:{code:"OBJECT_NOT_FOUND",message:"Unknown mock endpoint"}});return;}
      const envelope=await read(req),request=isExtension(envelope?.method)?normalizeSnapshotExtensionRequest(envelope):normalizeProviderRequest(envelope);({id,method}=request);
      const {revision:requestRevision,moduleName,rootModuleName,occurrencePath,parentOccurrencePath,depth,limit,cursor,queryKind,crossHierarchy,corner,mode:timingMode}=request.params;
      const clip=value=>value.slice(0,256),clipPath=value=>Object.freeze(value.map(part=>part.slice(0,64)));
      requests.push(Object.freeze({method,...(requestRevision!==undefined&&{revision:requestRevision}),
        ...(adapter&&{requestId:request.params.requestId??id}),
        ...(adapter&&method==="design.getModuleGraph"&&{includeLeafCells:request.params.includeLeafCells}),
        ...(method==="design.getRevisionMapping"&&{fromRevision:request.params.from.sourceRevision,toRevision:request.params.to.sourceRevision}),
        ...(moduleName!==undefined&&{moduleName:clip(moduleName)}),...(rootModuleName!==undefined&&{rootModuleName:clip(rootModuleName)}),
        ...(occurrencePath!==undefined&&{occurrencePath:clipPath(occurrencePath)}),
        ...(parentOccurrencePath!==undefined&&{parentOccurrencePath:clipPath(parentOccurrencePath)}),
        ...(depth!==undefined&&{depth}),...(limit!==undefined&&{limit}),...(cursor!==undefined&&{cursor:cursor===null?null:clip(cursor)}),
        ...(queryKind!==undefined&&{queryKind}),...(crossHierarchy!==undefined&&{crossHierarchy}),
        ...(Array.isArray(request.params.through)&&{throughCount:request.params.through.length}),
        ...(corner!==undefined&&{corner:clip(corner)}),...(timingMode!==undefined&&{mode:clip(timingMode)}),
        ...([moduleName,rootModuleName,cursor,corner,timingMode].some(value=>typeof value==="string"&&value.length>256)||
          [...occurrencePath||[],...parentOccurrencePath||[]].some(part=>part.length>64)?{metadataTruncated:true}:{})}));
      if(requests.length>2048)requests.shift();
      if(mode==="http-500"&&(modeMethod===null||modeMethod===method)){send(res,500,{error:{code:"PROVIDER_UNREACHABLE",message:"Injected mock HTTP failure"}});return;}
      if(mode==="invalid-json"&&(modeMethod===null||modeMethod===method)){res.writeHead(200,{"content-type":"application/json","connection":"close"});res.end(`${MOCK_INVALID_JSON_SENTINEL} ${token} {invalid`);return;}
      active=new AbortController();
      if(method!=="design.cancelRequest"){
        activeKey=JSON.stringify(request.params.requestId??id);
        if(jobs.size>=32||jobs.has(activeKey))throw error("PROVIDER_BUSY","Mock request budget reached");jobs.set(activeKey,active);
      }
      res.once("close",()=>{if(!res.writableFinished)active.abort();});
      const result=normalizeResult(method,await dispatch(method,request.params,active.signal));
      if(!active.signal.aborted)send(res,200,{jsonrpc:"2.0",id,result});
      else send(res,200,{jsonrpc:"2.0",id,error:{code:PROVIDER_ERROR_CODES.CANCELLED,message:"Request cancelled",data:{code:"CANCELLED"}}});
    }catch(original){
      if(req.aborted||res.destroyed)return;
      const symbol=Object.hasOwn(PROVIDER_ERROR_CODES,original.code)?original.code:null;
      if(original.code!=="CANCELLED")record(original,method);
      send(res,200,{jsonrpc:"2.0",id,error:symbol?{code:PROVIDER_ERROR_CODES[symbol],message:"Mock provider query failed",data:{code:symbol,...(symbol==="PROVIDER_BUSY"&&{retryAfterMs:50})}}:
        {code:original.code==="INVALID_JSON"?-32700:-32602,message:"Invalid mock provider request"}});
    }finally{if(activeKey!==undefined&&jobs.get(activeKey)===active)jobs.delete(activeKey);}
  });
  server.maxConnections=64;
  return {server,dispatch:async(method,params)=>normalizeResult(method,await dispatch(method,params)),
    advanceRevision:advance,revision:()=>adapter?.revision()??revision,requests:()=>Object.freeze([...requests]),
    async listen(port=0){server.listen(port,"127.0.0.1");await new Promise((resolve,reject)=>{server.once("listening",resolve);server.once("error",reject);});return server.address();},
    async close(){closed=true;for(const job of jobs.values())job.abort();for(const client of clients){clearInterval(client.timer);client.res.end();}server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));}};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const log=createTerminalLog("mock-provider");
  try{
    let port=0,largeNodeCount=2101,testControls=false,mappingFixture=false,tokenFd;
    for(let index=2;index<process.argv.length;index++)switch(process.argv[index]){
      case "--port":port=Number(process.argv[++index]);break;
      case "--large-nodes":largeNodeCount=Number(process.argv[++index]);break;
      case "--test-controls":testControls=true;break;
      case "--mapping-fixture":mappingFixture=true;break;
      case "--provider-token-fd":tokenFd=process.argv[++index];break;
      default:throw error("PROVIDER_UNAUTHORIZED","Unknown mock provider argument; use environment or token descriptor");
    }
    if(!Number.isInteger(port)||port<0||port>65535)throw error("BUDGET_EXCEEDED","Invalid mock provider port");
    const provider=createMockEdaProvider({token:readProviderToken({tokenFd}),largeNodeCount,testControls,mappingFixture,log});
    const address=await provider.listen(port);console.log(JSON.stringify({event:"ready",host:"127.0.0.1",port:address.port,url:`http://127.0.0.1:${address.port}`,protocol:PROVIDER_PROTOCOL}));
    process.once("SIGINT",()=>void provider.close());process.once("SIGTERM",()=>void provider.close());
  }catch(original){log.error("provider.mock.start-failed",original,{operation:"provider.mock.start",code:original.code||"provider.mock.failed"});process.exitCode=1;}
}
