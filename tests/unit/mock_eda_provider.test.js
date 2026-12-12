import assert from "node:assert/strict";
import test from "node:test";
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { createMockDesign, flattenMockHierarchy, traceMockSubgraph, createMockEdaProvider } from "../../tools/mock_eda_provider.mjs";
import { normalizeProviderParams, normalizeProviderResult, normalizeProviderResponse, normalizeProviderEvent, PROVIDER_ERROR_CODES } from "../../src/contracts/data_provider.js";
import { providerModuleToIr } from "../../src/domains/netlist/provider_ir_adapter.js";
import { buildModuleFullGraph } from "../../src/app/moduleWorkspace.js";
import { createModuleParameterEnvironment } from "../../src/netlist/parameter_occurrence.js";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { timingOverlayToDataset } from "../../src/domains/netlist/provider_timing_adapter.js";
import { validateProviderTraceSourceRefs } from "../../src/domains/netlist/provider_focused_roots.js";

const token="mock-test-private";
const scope={designId:"mock-chip",revision:1,moduleName:"child",occurrencePath:["u0"]};
const ref=(kind,canonicalId,moduleName="child",occurrencePath=["u0"])=>({canonicalId,displayName:canonicalId,escaped:false,kind,moduleName,occurrencePath,signalSpan:null});

test("Mock snapshots preserve parameterized repeated instances, concat/slice, escaped scalar, unknown and disconnected pins",()=>{
  const first=createMockDesign(1,8),second=createMockDesign(2,8);
  for(const graph of first.values())assert.deepEqual(normalizeProviderResult("design.getModuleGraph",graph),graph);
  const top=first.get("top");
  assert.deepEqual(top.cells.slice(0,2).map(cell=>cell.parameterBinding[0].value),[8,8]);
  assert.deepEqual(top.cells.slice(0,2).map(cell=>cell.parameterBinding.find(item=>item.canonicalId==="DRIVE").value),[1,2]);
  assert.equal(top.cells[2].escaped,true);assert.equal(top.cells[2].blackbox,true);
  assert.equal(top.nets.find(net=>net.canonicalId==="route/net[0]").range,null);
  assert.equal(top.connections.find(item=>item.cellId==="u1"&&item.pinId==="A").signal.kind,"concat");
  assert.ok(top.connections.some(item=>item.signal===null));
  assert.equal(first.get("child").cells[1].type,"OP_BUF");assert.equal(second.get("child").cells[1].type,"OP_NOT");
  assert.ok(Object.isFrozen(top.cells[0]));
  const child=providerModuleToIr(first.get("child")),parent=providerModuleToIr(top);
  const environment=createModuleParameterEnvironment(child,parent.cells[0],createModuleParameterEnvironment(parent));
  assert.deepEqual(environment.diagnostics,[]);assert.equal(environment.resolve("WIDTH").value,8);
});

test("Mock vector buffers and inverters have verified eight-bit interfaces at both revisions",()=>{
  for(const revision of [1,2]){
    const models=createMockDesign(revision,8,{nestedHierarchy:true});
    const moduleLibrary=[...models.values()].map(providerModuleToIr);
    for(const module of moduleLibrary.filter(item=>["child","leaf"].includes(item.name))){
      const graph=buildModuleFullGraph({module,moduleLibrary});
      assert.deepEqual(graph.diagnostics.filter(row=>row.code==="naming-interface-mismatch"),[]);
      const gates=graph.nodes.filter(node=>node.kind==="cell"&&!node.ref.isHinst);
      assert.equal(gates.length,module.name==="child"?3:1);
      for(const gate of gates){
        assert.equal(gate.operatorInfo?.interfaceStatus,"verified");
        assert.equal(gate.operatorInfo.family,revision===2&&gate.ref.instance==="buf1"?"NOT":"BUF");
        assert.deepEqual(gate.operatorInfo.ports.map(port=>port.actualWidth),[8,8]);
      }
    }
  }
});

test("Mock large graph exceeds Canvas node threshold without a Verilog or timing file",()=>{
  const models=createMockDesign(1);
  assert.equal(models.get("large").cells.length,2101);
  assert.equal(models.get("large").connections.length,4202);
});

test("Optional nested fixture preserves canonical slash components and bounded upstream page sizes",async t=>{
  const provider=createMockEdaProvider({token,largeNodeCount:8,nestedHierarchy:true,hierarchyPageSize:1});
  t.after(()=>provider.close());
  const info=await provider.dispatch("design.getInfo",{});assert.equal(info.moduleCount,4);
  const query={designId:"mock-chip",revision:1,rootModuleName:"top",parentOccurrencePath:[],depth:1,limit:100,cursor:null};
  const first=await provider.dispatch("design.getHierarchy",query);assert.equal(first.nodes.length,1);assert.equal(first.nextCursor,"1");
  assert.equal(first.nodes[0].childCount,1);
  const nested=await provider.dispatch("design.getHierarchy",{...query,parentOccurrencePath:["u0"]});
  assert.deepEqual(nested.nodes[0].canonicalPath,["u0","nested/u[0]"]);assert.equal(nested.nodes[0].escaped,true);
  const graph=await provider.dispatch("design.getModuleGraph",{designId:"mock-chip",revision:1,rootModuleName:"top",moduleName:"leaf",occurrencePath:["u0","nested/u[0]"],includeLeafCells:true});
  assert.equal(graph.cells[0].canonicalId,"leafbuf");
});

test("Mock traces derive a real bounded cone/path and preserve source arrays and stable canonical topology",()=>{
  const graph={...createMockDesign(1,8).get("child"),occurrencePath:["u0"]},before=JSON.stringify(graph);
  const query={...scope,queryKind:"cone",roots:[ref("cell","buf0")],faninDepth:0,fanoutDepth:1,crossHierarchy:false,maxNodes:10,requestId:"cone"};
  const cone=traceMockSubgraph(graph,normalizeProviderParams("design.traceSubgraph",query));
  assert.deepEqual(cone.module.cells.map(cell=>cell.canonicalId),["buf0","buf1"]);
  assert.equal(cone.module.ports.length,0);assert.equal(cone.truncated,false);
  const path={...scope,queryKind:"path",starts:[ref("port","A")],ends:[ref("port","Y")],crossHierarchy:false,maxNodes:10,requestId:"path"};
  const complete=traceMockSubgraph(graph,path);assert.equal(complete.module.cells.length,2);assert.equal(complete.module.ports.length,2);
  const bounded=traceMockSubgraph(graph,{...path,maxNodes:1});
  assert.equal(bounded.module.cells.length+bounded.module.ports.length,1);assert.equal(bounded.truncated,true);assert.equal(bounded.boundaries[0].reason,"budget");
  const empty=traceMockSubgraph(graph,{...path,starts:[ref("port","Y")],ends:[ref("port","A")]});
  assert.equal(empty.module.cells.length,0);assert.equal(empty.truncated,false);assert.deepEqual(empty.module.assigns,[]);
  const alias=traceMockSubgraph(graph,{...path,ends:[{...ref("net","status[3:0]"),escaped:true}]});
  assert.deepEqual(alias.module.assigns.map(item=>item.canonicalId),["status_alias"]);
  assert.equal(JSON.stringify(graph),before);
  assert.throws(()=>traceMockSubgraph(graph,{...query,roots:[ref("cell","missing")]}),{code:"OBJECT_NOT_FOUND"});
  assert.throws(()=>traceMockSubgraph(graph,{...query,roots:[ref("cell","buf0","child",["u1"])]}),{code:"OBJECT_NOT_FOUND"});
});

test("Mock ordered path checkpoints preserve direction and bit identity within one bounded search",()=>{
  const graph={...createMockDesign(1,8).get("child"),occurrencePath:["u0"]},before=JSON.stringify(graph);
  const portBit=(name,index)=>({...ref("port",name),signalSpan:{signalId:name,left:index,right:index}});
  const pinBit=(name,terminal,index)=>({...ref("pin",name),terminalId:terminal,signalSpan:{signalId:terminal,left:index,right:index}});
  const query={...scope,queryKind:"path",starts:[portBit("A",0)],ends:[portBit("Y",0)],crossHierarchy:false,maxNodes:10,requestId:"ordered"};
  const through=[pinBit("buf0","Y",0),pinBit("buf1","Y",0)];
  const ordered=traceMockSubgraph(graph,{...query,through});
  assert.deepEqual(ordered.module.cells.map(cell=>cell.canonicalId),["buf0","buf1"]);assert.equal(ordered.truncated,false);
  const reversed=traceMockSubgraph(graph,{...query,through:[...through].reverse()});
  assert.equal(reversed.module.cells.length,0);assert.equal(reversed.truncated,false);
  const differentBits=traceMockSubgraph(graph,{...query,starts:[ref("port","A")],ends:[ref("port","Y")],
    through:[pinBit("buf0","Y",0),pinBit("buf0","Y",1)]});
  assert.equal(differentBits.module.cells.length,0,"A checkpoint cannot teleport between bits of the same formal pin");
  assert.deepEqual(traceMockSubgraph(graph,{...query,through:[]}),traceMockSubgraph(graph,query));
  const bounded=traceMockSubgraph(graph,{...query,through,maxNodes:1});
  assert.equal(bounded.truncated,true);assert.ok(bounded.module.cells.length+bounded.module.ports.length<=1);
  assert.equal(bounded.boundaries[0].reason,"budget");assert.equal(JSON.stringify(graph),before);
});

test("Mock cross-hierarchy trace composes real bit bindings and expands only derived candidates",()=>{
  const models=createMockDesign(1,8),top=models.get("top"),before=JSON.stringify(top);
  const flat=flattenMockHierarchy(top,models);
  assert.deepEqual(flat.module.cells.map(cell=>cell.canonicalId),["u0/buf0","u0/buf1","u1/buf0","u1/buf1","control/u[0]"]);
  const input=flat.module.connections.find(item=>item.cellId==="u1/buf0"&&item.pinId==="A").signal;
  assert.equal(input.kind,"concat");assert.equal(input.items[1].canonicalId,"middle");
  const assign=flat.module.assigns.find(item=>item.canonicalId==="u1/status_alias");
  assert.equal(assign.rhs.canonicalId,"middle");assert.equal(assign.rhs.signalSpan.left,0);
  const path={designId:"mock-chip",revision:1,moduleName:"top",occurrencePath:[],queryKind:"path",starts:[ref("port","a","top",[])],
    ends:[ref("port","Y","child",["u1"])],crossHierarchy:true,maxNodes:20,requestId:"cross"};
  const result=traceMockSubgraph(flat.module,path,flat.aliases);
  assert.ok(result.module.cells.some(cell=>cell.canonicalId.startsWith("u0/")));
  assert.ok(result.module.cells.some(cell=>cell.canonicalId.startsWith("u1/")));
  assert.equal(result.truncated,false);assert.equal(JSON.stringify(top),before);
  const bitRef=(name,index)=>({...ref("port",name,"top",[]),signalSpan:{signalId:name,left:index,right:index}});
  const disconnected=traceMockSubgraph(flat.module,{...path,starts:[bitRef("a",7)],ends:[bitRef("y",7)]},flat.aliases);
  assert.equal(disconnected.module.cells.length,0);assert.equal(disconnected.truncated,false,"constant concatenation bit is independent of a[7]");
  assert.deepEqual(disconnected.module.assigns,[]);
  const connected=traceMockSubgraph(flat.module,{...path,starts:[bitRef("a",0)],ends:[bitRef("y",0)]},flat.aliases);
  assert.equal(connected.module.cells.length,4);assert.equal(connected.truncated,false);
  const coneQuery={designId:"mock-chip",revision:1,moduleName:"top",occurrencePath:[],queryKind:"cone",roots:[{...bitRef("a",7),kind:"net"}],
    faninDepth:0,fanoutDepth:10,crossHierarchy:true,maxNodes:20,requestId:"bit-cone"};
  const cone=traceMockSubgraph(flat.module,normalizeProviderParams("design.traceSubgraph",coneQuery),flat.aliases);
  assert.deepEqual(cone.module.cells.map(cell=>cell.canonicalId),["u0/buf0","u0/buf1"]);
  const constantPin={...ref("pin","u1","top",[]),terminalId:"A",signalSpan:{signalId:"A",left:7,right:7}};
  const constant=traceMockSubgraph(flat.module,{...coneQuery,roots:[constantPin],faninDepth:10,fanoutDepth:0},flat.aliases);
  assert.equal(constant.module.cells.length,0,"input pin's constant concatenation bit has no upstream cell");
});

test("Mock flattened identities retain real source modules and complete canonical occurrence components",()=>{
  const models=createMockDesign(1,8,{nestedHierarchy:true}),top=models.get("top"),before=JSON.stringify([...models]);
  const flat=flattenMockHierarchy(top,models).module;
  const left=flat.cells.find(item=>item.canonicalId==="u0/buf0"),right=flat.cells.find(item=>item.canonicalId==="u1/buf0");
  assert.deepEqual(left.sourceRef,{...ref("cell","buf0","child",["u0"])});
  assert.deepEqual(right.sourceRef,{...ref("cell","buf0","child",["u1"])});
  assert.notDeepEqual(left.sourceRef,right.sourceRef);
  const nested=flat.cells.find(item=>item.canonicalId==="u0/nested/u[0]/leafbuf");
  assert.deepEqual(nested.sourceRef,ref("cell","leafbuf","leaf",["u0","nested/u[0]"]));
  const internal=flat.nets.find(item=>item.canonicalId==="u0/internal");
  assert.deepEqual(internal.sourceRef,ref("net","internal","child",["u0"]));
  assert.equal(internal.sourceRef.signalSpan,null);assert.deepEqual(internal.signalSpan,{signalId:"u0/internal",left:7,right:0});
  const escaped=flat.nets.find(item=>item.canonicalId==="u1/status[3:0]");
  assert.equal(escaped.sourceRef.canonicalId,"status[3:0]");assert.equal(escaped.sourceRef.escaped,true);
  assert.deepEqual(escaped.sourceRef.occurrencePath,["u1"]);
  assert.ok(flat.ports.every(item=>!item.sourceRef));assert.equal(flat.nets.find(item=>item.canonicalId==="a").sourceRef,undefined);
  const tuples=flat.cells.map(item=>JSON.stringify([item.sourceRef.kind,item.sourceRef.moduleName,item.sourceRef.occurrencePath,item.sourceRef.canonicalId]));
  assert.equal(new Set(tuples).size,tuples.length);assert.equal(new Set(flat.cells.map(item=>item.canonicalId)).size,flat.cells.length);
  const path=traceMockSubgraph(flat,{designId:"mock-chip",revision:1,moduleName:"top",occurrencePath:[],queryKind:"path",
    starts:[ref("port","a","top",[])],ends:[ref("port","y","top",[])],crossHierarchy:true,maxNodes:30,requestId:"source-path"});
  assert.ok(path.module.cells.some(item=>item.canonicalId==="u0/buf0"));assert.ok(path.module.cells.some(item=>item.canonicalId==="u1/buf0"));
  assert.ok(path.module.cells.every(item=>!item.canonicalId.endsWith("/tail")),"Source-only tail connections remain outside the derived ROI");
  assert.ok(models.get("child").connections.some(item=>item.cellId==="tail"&&item.pinId==="A"&&item.signal.canonicalId==="internal"));
  const library=[...models.values()].map(providerModuleToIr),module=library.find(item=>item.name==="top");
  const validate=value=>validateProviderTraceSourceRefs({module:value},{module,moduleLibrary:library,rootModuleName:"top",crossHierarchy:true});
  validate(flat);
  const duplicate=structuredClone(flat);duplicate.cells[1].sourceRef=duplicate.cells[0].sourceRef;
  assert.throws(()=>validate(duplicate),{code:"provider.invalid-source-ref"});
  const childRoot={...models.get("child"),rootModuleName:"top",occurrencePath:["u1"]};
  const childFlat=flattenMockHierarchy(childRoot,models).module;
  assert.deepEqual(childFlat.cells.find(item=>item.canonicalId==="buf0").sourceRef.occurrencePath,["u1"]);
  assert.deepEqual(childFlat.cells.find(item=>item.canonicalId==="nested/u[0]/leafbuf").sourceRef.occurrencePath,["u1","nested/u[0]"]);
  assert.equal(JSON.stringify([...models]),before,"Flattened source metadata never mutates retained Provider snapshots");
});

async function harness(t,testControls=true){
  const logs=[],provider=createMockEdaProvider({token,largeNodeCount:8,testControls,log:{error:(...args)=>logs.push(args)}});
  const address=await provider.listen();t.after(()=>provider.close());let serial=0;
  const base=`http://127.0.0.1:${address.port}`;
  async function rpc(method,params,id=++serial){const response=await fetch(base+"/rpc",{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id,method,params})});return response.json();}
  async function control(value){return fetch(base+"/test/control",{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(value)});}
  return {provider,base,rpc,control,logs};
}

test("Mock HTTP validates all seven methods and optional subscription; hierarchy is lazy and paginated",async t=>{
  const h=await harness(t);
  assert.equal((await fetch(h.base+"/rpc")).status,401);
  const malformed=await fetch(h.base+"/rpc",{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:`{"secret":"${token}`});
  assert.equal((await malformed.json()).error.code,-32700);
  assert.ok(!JSON.stringify(h.logs.map(row=>sanitizeLogDetails({error:row[1]}))).includes(token),"JSON parse diagnostics omit request excerpts");
  const cases=[
    ["provider.getCapabilities",{}],["design.getInfo",{}],
    ["design.getHierarchy",{designId:"mock-chip",revision:1,parentOccurrencePath:[],depth:1,limit:1,cursor:null}],
    ["design.getModuleGraph",{...scope,includeLeafCells:true}],
    ["design.traceSubgraph",{...scope,queryKind:"cone",roots:[ref("cell","buf0")],faninDepth:1,fanoutDepth:1,crossHierarchy:false,maxNodes:10,requestId:"trace"}],
    ["timing.getOverlay",{...scope,scope:"occurrence",corner:"slow",mode:"functional"}],
    ["design.cancelRequest",{requestId:"unknown"}],["events.subscribe",{designId:"mock-chip",sinceRevision:0}]
  ];
  for(const [method,params]of cases){const response=await h.rpc(method,params);assert.equal(response.error,undefined,JSON.stringify(response.error));normalizeProviderResponse(method,response);}
  const capabilities=(await h.rpc("provider.getCapabilities",{})).result;
  assert.deepEqual(capabilities.timingContexts,[{corner:"slow",mode:"functional",unit:"ns"}]);
  assert.ok(capabilities.capabilities.includes("traceOrderedPath"));
  const first=(await h.rpc("design.getHierarchy",cases[2][1])).result;
  assert.equal(first.nodes.length,1);assert.equal(first.nextCursor,"1");assert.equal(first.truncated,true);
  const last=(await h.rpc("design.getHierarchy",{...cases[2][1],cursor:first.nextCursor})).result;
  assert.equal(last.nodes[0].canonicalId,"u1");assert.equal(last.nextCursor,null);
  const child=(await h.rpc("design.getHierarchy",{...cases[2][1],parentOccurrencePath:["u0"],limit:10})).result;
  assert.deepEqual(child.nodes,[]);
  const wrong=await h.rpc("design.getModuleGraph",{...scope,occurrencePath:["unknown"],includeLeafCells:true});
  assert.equal(wrong.error.data.code,"OBJECT_NOT_FOUND");
  const rooted=(await h.rpc("design.getHierarchy",{...cases[2][1],rootModuleName:"large",limit:100})).result;
  assert.equal(rooted.rootModuleName,"large");assert.deepEqual(rooted.nodes,[]);
  const instance=(await h.rpc("design.getModuleGraph",{...scope,rootModuleName:"top",occurrencePath:["u1"],includeLeafCells:true})).result;
  assert.equal(instance.rootModuleName,"top");assert.equal(instance.parameterBinding.find(item=>item.canonicalId==="DRIVE").value,2);
  const timing=(await h.rpc("timing.getOverlay",{...scope,rootModuleName:"top",scope:"module",corner:"slow",mode:"functional"})).result;
  assert.equal(timing.rootModuleName,"top");
  const dataset=timingOverlayToDataset(timing,{rootModuleName:"top"});
  assert.equal(dataset.unappliedRecords.length,0);assert.ok(dataset.records.some(item=>item.point==="buf0/Y"&&item.slack===-0.12));
  const trace=(await h.rpc("design.traceSubgraph",{...cases[4][1],rootModuleName:"top"})).result;
  assert.equal(trace.rootModuleName,"top");assert.equal(trace.module.rootModuleName,"top");
  const ordered=(await h.rpc("design.traceSubgraph",{...scope,rootModuleName:"top",queryKind:"path",
    starts:[ref("port","A")],ends:[ref("port","Y")],through:[{...ref("pin","buf0"),terminalId:"Y"}],
    crossHierarchy:false,maxNodes:10,requestId:"ordered-http"})).result;
  assert.deepEqual(ordered.module.cells.map(cell=>cell.canonicalId),["buf0","buf1"]);
  const observed=h.provider.requests();
  assert.ok(Object.isFrozen(observed));assert.ok(observed.every(Object.isFrozen));
  assert.ok(observed.some(item=>item.method==="design.traceSubgraph"&&item.rootModuleName==="top"));
  assert.ok(observed.some(item=>item.method==="design.traceSubgraph"&&item.throughCount===1));
  assert.ok(!JSON.stringify(observed).includes(token));
});

test("Mock revision events replay and historical snapshots/timing remain revision-bound",async t=>{
  const h=await harness(t);const events=[];
  const stream=await new Promise((resolve,reject)=>{
    const req=request(h.base+"/events",{headers:{authorization:"Bearer "+token},agent:false},res=>{
      let text="";res.setEncoding("utf8");res.on("data",part=>{text+=part;const match=/^data: (.*)$/m.exec(text);if(match)events.push(JSON.parse(match[1]));});
      resolve({close:()=>{req.destroy();res.destroy();}});
    });req.on("error",reject);req.end();
  });t.after(stream.close);
  await h.control({action:"advance-revision"});const deadline=Date.now()+1000;while(!events.length&&Date.now()<deadline)await sleep(5);
  assert.equal(events.length,1);assert.equal(normalizeProviderEvent(events[0]).newRevision,2);
  assert.equal((await h.rpc("design.getInfo",{})).result.sourceRevision,2);
  const old=(await h.rpc("design.getModuleGraph",{...scope,includeLeafCells:true})).result;
  const next=(await h.rpc("design.getModuleGraph",{...scope,revision:2,includeLeafCells:true})).result;
  assert.equal(old.cells[1].type,"OP_BUF");assert.equal(next.cells[1].type,"OP_NOT");
  const timing=(await h.rpc("timing.getOverlay",{...scope,scope:"module",corner:"slow",mode:"functional"})).result;
  assert.equal(timing.sourceRevision,1);assert.equal(timing.staRunId,"mock-sta-1");
  assert.equal(timing.paths.length,1);assert.equal(timing.paths[0].start.kind,"port");
  const replay=await new Promise((resolve,reject)=>{
    const req=request(h.base+"/events",{headers:{authorization:"Bearer "+token,"last-event-id":"0"},agent:false},res=>{
      let text="";res.on("data",part=>{text+=part;const match=/^data: (.*)$/m.exec(text);if(match){resolve(JSON.parse(match[1]));req.destroy();res.destroy();}});
    });req.on("error",reject);req.end();
  });assert.equal(replay.eventId,1);
});

test("Mock cancellation stays available at capacity and distinguishes numeric/string request identities",async t=>{
  const h=await harness(t);const params={...scope,includeLeafCells:true};
  await h.control({action:"mode",mode:"slow",method:"design.getModuleGraph",delayMs:30000});
  const ids=[1,"1",...Array.from({length:30},(_,index)=>"pending-"+index)];
  const pending=ids.map(id=>h.rpc("design.getModuleGraph",params,id).catch(()=>null));
  await sleep(50);
  const capacity=await h.rpc("design.getModuleGraph",params,"overflow");assert.equal(capacity.error.data.code,"PROVIDER_BUSY");
  for(const id of ids){const cancel=await h.rpc("design.cancelRequest",{requestId:id},"cancel:"+JSON.stringify(id));assert.equal(cancel.result.cancelled,true);}
  const cancelled=await Promise.all(pending);assert.ok(cancelled.every(value=>value.error.data.code==="CANCELLED"));
  const self=await h.rpc("design.cancelRequest",{requestId:"self"},"self");assert.equal(self.result.cancelled,false);
});

test("Mock explicit test controls inject busy/slow failures, request cancellation and recovery without cancelling unrelated reads",async t=>{
  const h=await harness(t);
  await h.control({action:"mode",mode:"busy",method:"design.getModuleGraph"});
  const params={...scope,includeLeafCells:true};const busy=await h.rpc("design.getModuleGraph",params);
  assert.equal(busy.error.code,PROVIDER_ERROR_CODES.PROVIDER_BUSY);assert.equal((await h.rpc("design.getInfo",{})).result.sourceRevision,1);
  await h.control({action:"mode",mode:"slow",method:"design.getModuleGraph",delayMs:1000});
  const pending=h.rpc("design.getModuleGraph",params,"slow-request");await sleep(30);
  assert.equal((await h.rpc("design.cancelRequest",{requestId:"slow-request"})).result.cancelled,true);
  assert.equal((await pending).error.data.code,"CANCELLED");
  await h.control({action:"mode",mode:"normal"});
  assert.equal((await h.rpc("design.getModuleGraph",params)).result.canonicalId,"child");
  assert.ok(h.logs.every(row=>!row[1].message.includes(token)));
  const isolated=await harness(t,false);assert.equal((await isolated.control({action:"advance-revision"})).status,404);assert.equal(isolated.provider.revision(),1);
});
