import { observePage, observeBackend, diagnosticStep } from "./acceptance_diagnostics.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { request } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { normalizeProviderParams, normalizeProviderResponse, normalizeProviderEvent } from "../../src/contracts/data_provider.js";
import { providerDesignToDocument, providerModuleGraphOverrides } from "../../src/domains/netlist/provider_ir_adapter.js";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { AnchorLayeredLayoutProvider } from "../../src/layout/anchor_layout_provider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";
import { PROVIDER_SNAPSHOT_EXTENSION_METHODS, normalizeSnapshotExtensionParams, normalizeSnapshotExtensionResponse } from "../../src/contracts/provider_snapshot_extension.js";
import { compareMappedModules } from "../../src/domains/netlist/mapping_compare.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const binary = process.env.NGB_YOSYS_BINARY || "yosys";
const available = process.platform === "linux" && spawnSync(binary,["-V"],{encoding:"utf8"});
const outputBase = process.env.NGB_RELEASE_EVIDENCE || join(root,"dc_runs/phase4_yosys_adapter");
let output = outputBase;
const secret = "yosys-reference-test-private";

async function until(read,label,timeout=15000) {
  const end=Date.now()+timeout;
  while(Date.now()<end){const result=await read();if(result)return result;await sleep(20);}
  throw new Error("Timed out: "+label);
}
function lines(child) {
  let buffer="",error=""; const events=[];
  child.stdout.on("data",chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf("\n"))>=0){
    const line=buffer.slice(0,end);buffer=buffer.slice(end+1);
    try {events.push(JSON.parse(line));if(events.length>128)events.shift();} catch { /* Launcher summaries are not JSON. */ }
  }});
  observeBackend(child, "adapter");
  child.stderr.on("data",chunk=>{error=(error+chunk).slice(-8000);});
  return {events,error:()=>error,wait:predicate=>until(()=>events.find(predicate),"process record")};
}
function subscribe(url,token,lastId=0,normalize=normalizeProviderEvent) {
  const events=[]; let stream,buffer="";
  const req=request(url,{headers:{authorization:"Bearer "+token,"last-event-id":String(lastId)}});
  const opened=new Promise((resolve,reject)=>{
    req.once("error",reject);req.once("response",response=>{
      stream=response;
      if(response.statusCode!==200){response.resume();reject(new Error("Provider event status "+response.statusCode));return;}
      response.setEncoding("utf8");response.on("error",()=>{});
      response.on("data",chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf("\n\n"))>=0){
        const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);const data=/^data: (.*)$/m.exec(frame);
        if(data)events.push(normalize(JSON.parse(data[1])));
      }});resolve();
    });req.end();
  });
  return {events,opened,close(){stream?.destroy();req.destroy();}};
}

test("optional Yosys adapter preserves real RTLIL, revisions, tracing and structural mapping",{
  skip:!available||available.error||available.status!==0 ? "Yosys is unavailable; optional adapter has no default dependency" : false,
  timeout:120000
},async t=>{
  await mkdir(outputBase,{recursive:true});
  output=await mkdtemp(join(outputBase,"run-"));
  const child=spawn(process.env.NGB_PYTHON||"python3",["-B",join(root,"examples/yosys_adapter/yosys_provider.py"),"--yosys",binary],{
    cwd:output,env:{...process.env,NGB_PROVIDER_TOKEN:secret,TMPDIR:output},stdio:["pipe","pipe","pipe"]});
  const closed=new Promise(resolve=>child.once("close",resolve));
  const host=lines(child);let stream;
  t.after(async()=>{stream?.close();child.kill();await closed;assert.ok(!host.error().includes(secret),"Adapter diagnostics must redact credentials");});
  const ready=await host.wait(record=>record.event==="ready");
  const url=`http://127.0.0.1:${ready.port}`;
  let sequence=0;
  async function ask(method,params,allowError=false){
    const extension=PROVIDER_SNAPSHOT_EXTENSION_METHODS.includes(method);
    (extension?normalizeSnapshotExtensionParams:normalizeProviderParams)(method,params);
    const id=++sequence;
    const response=await fetch(url+"/rpc",{method:"POST",headers:{authorization:"Bearer "+secret,"content-type":"application/json"},
      body:JSON.stringify({jsonrpc:"2.0",id,method,params})});
    assert.equal(response.status,200);
    const value=(extension?normalizeSnapshotExtensionResponse:normalizeProviderResponse)(method,await response.json());
    assert.equal(value.id,id);
    if(value.error&&!allowError)throw Object.assign(new Error(value.error.message),{code:value.error.data?.code||value.error.code});
    return allowError?value:value.result;
  }
  async function control(fields,wait=true){
    const id="control:"+(++sequence);child.stdin.write(JSON.stringify({id,...fields})+"\n");
    if(!wait)return id;
    const event=await host.wait(record=>record.id===id&&["control.completed","control.failed"].includes(record.event));
    assert.equal(event.event,"control.completed",event.code);return event.result;
  }
  const capabilities=await ask("provider.getCapabilities",{});
  assert.equal(capabilities.readOnly,true);
  assert.equal(capabilities.capabilities.includes("traceOrderedPath"),false,"The optional adapter does not claim ordered tracing");
  assert.ok(capabilities.capabilities.includes("revisionSnapshots")&&capabilities.capabilities.includes("cellMapping"));
  const initial=await ask("design.getInfo",{});
  assert.equal(initial.sourceRevision,1);
  const scope=revision=>({designId:initial.designId,revision,rootModuleName:"adapter_top",moduleName:"adapter_top",occurrencePath:[]});
  async function graph(revision,moduleName="adapter_top"){return ask("design.getModuleGraph",{...scope(revision),rootModuleName:moduleName,moduleName,includeLeafCells:true});}
  const top=await graph(1);
  assert.ok(top.cells.some(cell=>cell.moduleName?.startsWith("$paramod\\")));
  assert.ok(top.cells.some(cell=>cell.blackbox));
  assert.ok(top.nets.some(net=>net.canonicalId==="sig[3:0]"&&net.escaped&&net.range===null));
  assert.ok(top.connections.some(item=>item.signal===null),"Unconnected formal pins remain explicit");
  assert.ok(top.connections.some(item=>JSON.stringify(item.signal).includes('"bits":"z"')),"RTLIL z constants are preserved");
  const hierarchyParams={designId:initial.designId,revision:1,rootModuleName:"adapter_top",parentOccurrencePath:[],depth:1,limit:2,cursor:null};
  const hierarchy=await ask("design.getHierarchy",hierarchyParams);
  assert.equal(hierarchy.nodes.length,2);assert.equal(hierarchy.truncated,true);
  assert.equal(hierarchy.rootModuleName,"adapter_top");
  const rest=await ask("design.getHierarchy",{...hierarchyParams,cursor:hierarchy.nextCursor});
  assert.ok(rest.nodes.length);
  const moduleNames=[...new Set(["adapter_top",...hierarchy.nodes,...rest.nodes].map(item=>typeof item==="string"?item:item.moduleName))];
  const moduleValues=await Promise.all(moduleNames.map(name=>graph(1,name)));
  const document=providerDesignToDocument(initial,moduleValues);
  const childModule=moduleValues.find(module=>module.canonicalId.startsWith("$paramod\\"));
  const childRoot=await ask("design.getHierarchy",{...hierarchyParams,rootModuleName:childModule.canonicalId});
  assert.equal(childRoot.rootModuleName,childModule.canonicalId);assert.deepEqual(childRoot.nodes,[]);
  const occurrence=hierarchy.nodes.find(node=>node.moduleName===childModule.canonicalId)||rest.nodes.find(node=>node.moduleName===childModule.canonicalId);
  const scoped=await ask("design.getModuleGraph",{...scope(1),moduleName:childModule.canonicalId,occurrencePath:occurrence.canonicalPath,includeLeafCells:true});
  assert.equal(scoped.rootModuleName,"adapter_top");assert.deepEqual(scoped.occurrencePath,occurrence.canonicalPath);
  assert.ok(childModule.parameterBinding.some(parameter=>String(parameter.value).startsWith("32'b")),"RTLIL parameters retain bit-vector semantics");
  const provider=new AnchorLayeredLayoutProvider();
  assert.equal(provider.id,DEFAULT_LAYOUT_PROVIDER_ID);
  const workspace=await buildModuleWorkspace({module:document.model.modules.find(module=>module.name==="adapter_top"),
    moduleLibrary:document.model.modules,graphOverrides:providerModuleGraphOverrides(top),layoutProvider:provider,
    presentationPolicy:{connectionMode:"bus"},useFanoutHubs:true});
  assert.ok(workspace.graph.nodes.length&&workspace.graph.edges.length);
  const svg=createStandaloneSvg(renderSvgScene(workspace.scene));
  assert.ok(svg.startsWith('<?xml version="1.0"'));assert.ok(!svg.includes("NaN"));
  await writeFile(join(output,"yosys_read_snapshot.svg"),svg);
  const rootRef={canonicalId:"u_left",displayName:"u_left",escaped:false,kind:"cell",moduleName:"adapter_top",occurrencePath:[],signalSpan:null};
  const traceParams={...scope(1),queryKind:"cone",crossHierarchy:true,maxNodes:100,requestId:"trace-live",
    roots:[rootRef],faninDepth:1,fanoutDepth:1};
  const trace=await ask("design.traceSubgraph",traceParams);
  assert.equal(trace.rootModuleName,"adapter_top");assert.equal(trace.module.rootModuleName,"adapter_top");
  assert.ok(trace.module.cells.length);assert.ok(trace.boundaries.length,"Module-local hierarchy boundaries are explicit");
  const ref=(canonicalId,kind,extra={})=>({...rootRef,canonicalId,displayName:canonicalId,kind,...extra});
  const pathParams={...scope(1),queryKind:"path",crossHierarchy:false,maxNodes:100,requestId:"path-reverse",starts:[ref("lo","net")],ends:[ref("a","port")]};
  assert.deepEqual((await ask("design.traceSubgraph",pathParams)).module.cells,[],"A net cannot falsely reach its upstream primary input");
  const forwardPath=await ask("design.traceSubgraph",{...pathParams,requestId:"path-forward",starts:[ref("a","port")],ends:[ref("lo","net")]});
  assert.ok(forwardPath.module.cells.some(cell=>cell.canonicalId==="u_left"),"A primary input reaches the driven net through its actual cell");
  const unsupportedOrdered=await ask("design.traceSubgraph",{...pathParams,requestId:"unsupported-ordered",through:[rootRef]},true);
  assert.equal(unsupportedOrdered.error.code,-32602,"Direct callers cannot silently drop unsupported checkpoints");
  assert.deepEqual(await graph(1),top,"An unsupported ordered query preserves the existing source snapshot");
  for(const bad of [ref("a","cell"),ref("u_left","pin",{terminalId:"missing"})]){
    const invalid=await ask("design.traceSubgraph",{...traceParams,requestId:"invalid-root",roots:[bad]},true);
    assert.equal(invalid.error.data.code,"OBJECT_NOT_FOUND","Invalid typed references must not silently become wire or whole-cell roots");
  }
  const emptyTiming=await ask("timing.getOverlay",{...scope(1),scope:"module",corner:"none",mode:"no-sta"});
  assert.deepEqual(emptyTiming.records,[]);assert.match(emptyTiming.staRunId,/no-sta/);
  stream=subscribe(url+"/events",secret);await stream.opened;
  const busyTicket=await control({op:"pass",name:"hierarchy",holdMs:250},false);
  await host.wait(record=>record.id===busyTicket&&record.event==="control.started");
  const busy=await until(async()=>{
    const response=await ask("design.getModuleGraph",{...scope(1),includeLeafCells:true},true);
    return response.error?.data?.code==="PROVIDER_BUSY"&&response;
  },"real Yosys write-lock busy response",200);
  assert.equal(busy.error.code,-32003);
  await host.wait(record=>record.id===busyTicket&&record.event==="control.completed");
  const passRecords=[{sourcePass:"read_verilog",sourceRevision:1},{sourcePass:"hierarchy",sourceRevision:2}];
  for(const name of ["proc","opt","techmap","abc"]){
    passRecords.push(await control({op:"pass",name}));
    assert.equal((await ask("design.getInfo",{})).sourceRevision,passRecords.at(-1).sourceRevision);
  }
  await until(()=>stream.events.some(event=>event.newRevision===6),"revision SSE after abc");
  assert.deepEqual(stream.events.map(event=>event.newRevision),[1,2,3,4,5,6]);
  const snapshots=await(await fetch(url+"/snapshots",{headers:{authorization:"Bearer "+secret}})).json();
  assert.deepEqual(snapshots.snapshots.map(item=>item.sourceRevision),[1,2,3,4,5,6]);
  assert.ok(snapshots.snapshots[0].rawProcessCount>0,"read stage records raw processes without claiming live proc already ran");
  assert.equal(snapshots.snapshots[2].rawProcessCount,0);
  const after=await graph(6);
  assert.ok(after.cells.some(cell=>/^_|\$/.test(cell.canonicalId)),"Real mapped anonymous cell identities survive");
  const mapping=await(await fetch(url+"/mapping?from=3&to=6",{headers:{authorization:"Bearer "+secret}})).json();
  assert.ok(mapping.records.some(item=>item.relation==="restructured"));
  assert.ok(mapping.records.every(item=>item.evidence!=="shared-rtlil-output-bits"),"Snapshot-local numeric bit IDs cannot establish cross-revision identity");
  assert.match(mapping.semantics,/not formal equivalence/);
  const historical=await ask("design.listRevisions",{designId:initial.designId,limit:2,cursor:null});
  const catalogue=[...historical.snapshots];let next=historical.nextCursor;
  while(next!==null){const page=await ask("design.listRevisions",{designId:initial.designId,limit:2,cursor:next});catalogue.push(...page.snapshots);next=page.nextCursor;}
  assert.deepEqual(catalogue.map(row=>row.info.sourceRevision),[1,2,3,4,5,6]);
  assert.equal(catalogue[0].info.updatedAt,initial.updatedAt);assert.equal(catalogue[0].rawProcessCount,snapshots.snapshots[0].rawProcessCount);
  assert.deepEqual(catalogue.map(row=>row.sourcePass),["read_verilog","hierarchy","proc","opt","techmap","abc"]);
  const snapshotScope=sourceRevision=>({designId:initial.designId,sourceRevision,moduleName:"adapter_top",rootModuleName:"adapter_top",occurrencePath:[]});
  const standardized=await ask("design.getRevisionMapping",{from:snapshotScope(3),to:snapshotScope(6)});
  const preOpt=await graph(3),mapped=providerDesignToDocument(catalogue[2].info,[preOpt]),post=providerDesignToDocument(catalogue[5].info,[after]);
  const leftModule=mapped.model.modules[0],rightModule=post.model.modules[0];
  const compared=compareMappedModules({leftModule,rightModule,leftGraph:buildWorkspaceGraph(leftModule),rightGraph:buildWorkspaceGraph(rightModule),
    from:snapshotScope(3),to:snapshotScope(6),cellMapping:standardized.mapping});
  assert.deepEqual(compared.mapping.diagnostics,[]);assert.equal(compared.mapping.source,"provider");
  assert.ok(compared.mapping.changes.restructured.length>0,"Actual proc-before-opt to abc mapping remains a real N:M group");
  const stats=await control({op:"select",moduleHex:Buffer.from("adapter_top").toString("hex"),objectHex:Buffer.from("u_left").toString("hex")});
  assert.equal(stats.design.num_cells,1,"Actual Yosys select/stat chooses exactly the requested cell");
  await control({op:"trace-delay",milliseconds:1000});
  const pending=ask("design.traceSubgraph",{...traceParams,...scope(6),requestId:"cancel-live"},true);
  await sleep(50);
  assert.equal((await ask("design.cancelRequest",{requestId:"cancel-live"})).cancelled,true);
  assert.equal((await pending).error.data.code,"CANCELLED");
  await control({op:"trace-delay",milliseconds:0});
  assert.equal((await graph(1)).sourceRevision,1,"Old snapshots remain independently readable after optimization");
  const invalid=await ask("design.getHierarchy",{...hierarchyParams,revision:6,cursor:"PRIVATE_NETLIST_SENTINEL"+secret},true);
  assert.equal(invalid.error.code,-32602);
  await until(()=>host.error().includes('"operation": "provider.request"'),"structured adapter failure diagnostic");
  const failures=host.error().trim().split("\n").map(line=>JSON.parse(line)).filter(item=>item.details?.operation==="provider.request");
  assert.equal(failures.length,2);assert.ok(failures.every(item=>item.details.error.name==="ValueError"));
  assert.ok(failures.some(item=>item.details.error.message==="Ordered path checkpoints are not supported by this adapter"));
  assert.ok(failures.some(item=>item.details.error.message==="Invalid hierarchy cursor"));
  assert.ok(failures.every(item=>item.details.error.stack));assert.ok(!host.error().includes(secret));
  assert.ok(!host.error().includes("PRIVATE_NETLIST_SENTINEL"),"Invalid opaque cursors cannot expose input text through an original ValueError");
  assert.equal((await graph(6)).sourceRevision,6,"A bad read retains the published design snapshot");
  const evidence={yosysVersion:available.stdout.trim(),layoutProvider:provider.id,sourcePasses:passRecords,
    revisions:stream.events.map(event=>event.newRevision),snapshotCells:top.cells.length,mappedCells:after.cells.length,
    mappingRecords:mapping.records.length,standardSnapshotRevisions:catalogue.map(row=>row.info.sourceRevision),
    standardMappingGroups:standardized.mapping.groups.length,standardMappingChanges:Object.fromEntries(Object.entries(compared.mapping.changes).map(([key,groups])=>[key,groups.length])),
    busyVerified:true,cancelVerified:true,orderedPathUnsupported:true,structuredFailureVerified:true,
    browser:process.env.NGB_YOSYS_BROWSER==="1"?await browserEvidence(initial,moduleValues,url,secret,child,host):"not requested"};
  evidence.verilogIntermediateFiles=(await readdir(output,{recursive:true})).filter(name=>/\.(?:v|sv)$/i.test(name)).length;
  assert.equal(evidence.verilogIntermediateFiles,0,"No generated Verilog files are permitted in the isolated adapter run");
  evidence.artifactDirectory=output;
  await writeFile(join(output,"acceptance.json"),JSON.stringify(evidence,null,2));
  await writeFile(join(outputBase,"acceptance.json"),JSON.stringify(evidence,null,2));
  console.log(JSON.stringify({status:"passed",...evidence}));
});

test("optional pre-opt scalar and bus taps preserve source identity through Tcl and Yosys", {
  skip: process.env.NGB_YOSYS_BROWSER!=="1"||!available||available.error||available.status!==0,
  timeout:60000
}, async t=>{
  await mkdir(outputBase,{recursive:true});output=await mkdtemp(join(outputBase,"identity-"));
  const child=spawn(process.env.NGB_PYTHON||"python3",["-B",join(root,"examples/yosys_adapter/yosys_provider.py"),"--yosys",binary],
    {cwd:output,env:{...process.env,NGB_PROVIDER_TOKEN:secret},stdio:["pipe","pipe","pipe"]});
  const closed=new Promise(resolve=>child.once("close",resolve)),host=lines(child);
  t.after(async()=>{child.kill();await closed;});
  const ready=await host.wait(record=>record.event==='ready');
  for(const name of ['hierarchy','proc']){
    child.stdin.write(JSON.stringify({op:'pass',id:name,name})+'\n');
    const reply=await host.wait(record=>record.id===name&&['control.completed','control.failed'].includes(record.event));
    assert.equal(reply.event,'control.completed');
  }
  const {chromium}=await import(process.env.NGB_PLAYWRIGHT_MODULE||'playwright');
  const browser=await chromium.launch({headless:true,executablePath:process.env.NGB_CHROME,args:['--no-sandbox']});
  try{
    const raw=spawnSync(process.env.NGB_PYTHON||'python3',['-B','-c',
      'import json,sys; from pathlib import Path; sys.path.insert(0,str(Path(sys.argv[2]).parent)); from yosys_provider import Provider; '+
      'p=Provider(sys.argv[1],sys.argv[2],"adapter_top"); '+
      '\ntry:\n p.run_pass("hierarchy"); p.run_pass("proc"); m=p.snapshots[3]["raw"]["modules"]["adapter_top"]; '+
      'hi=m["netnames"]["hi"]["bits"]; lo=m["netnames"]["lo"]["bits"]; '+
      'c=next(c for c in m["cells"].values() if c["type"]=="$xor" and c["connections"]["A"]==lo+hi); '+
      'print(json.dumps(dict(sourceHiBits=hi,sourceLoBits=lo,targetABits=c["connections"]["A"],targetRange=[7,4])))'+
      '\nfinally:\n p.close()\n',binary,join(root,'examples/yosys_adapter/edge_cases.v')],{cwd:root,encoding:'utf8'});
    assert.equal(raw.status,0,raw.stderr);const rawBitOrder=JSON.parse(raw.stdout);
    assert.deepEqual(rawBitOrder.targetABits.slice(4,8),rawBitOrder.sourceHiBits);
    assert.deepEqual(rawBitOrder.targetABits.slice(0,4),rawBitOrder.sourceLoBits);
    const evidence=await shellBrowserEvidence(browser,`http://127.0.0.1:${ready.port}`,secret,child,host,true);
    evidence.crossTap.rawBitOrder=rawBitOrder;
    await writeFile(join(output,'acceptance.json'),JSON.stringify(evidence,null,2));
    console.log(JSON.stringify({status:'passed',escapedScalar:evidence,artifactDirectory:output}));
  }finally{await browser.close();}
});

async function browserEvidence(info,modules,providerUrl,providerToken,providerProcess,providerRecords){
  // Filled by the optional browser lane below; the standard test remains free
  // of browser packages, and never invokes the Verilog parser for provider data.
  const {chromium}=await import(process.env.NGB_PLAYWRIGHT_MODULE||"playwright");
  const server=spawn(process.execPath,[join(root,"tools/serve.mjs"),"--no-open","--no-interactive","--port","0"],{
    cwd:root,stdio:["ignore","pipe","pipe"],env:{...process.env,NGB_LOG_DIR:join(output,"browser_logs")}});
  const serverClosed=new Promise(resolve=>server.once("close",resolve));const state=lines(server);
  let browser;
  try{
    const ready=await state.wait(value=>value.event==="ready");
    browser=await chromium.launch({headless:true,executablePath:process.env.NGB_CHROME,args:["--no-sandbox"]});
    const page=await browser.newPage({viewport:{width:1440,height:980}});
    await observePage(page, "canvas");
    await page.goto(ready.url);
    const result=await page.evaluate(async({info,modules})=>{
      const {providerDesignToDocument,providerModuleGraphOverrides}=await import("/src/domains/netlist/provider_ir_adapter.js");
      const {buildModuleWorkspace}=await import("/src/app/moduleWorkspace.js");
      const {AnchorLayeredLayoutProvider}=await import("/src/layout/anchor_layout_provider.js");
      const {renderSvgScene}=await import("/src/render/svg_scene_renderer.js");
      const {getDisplayScene}=await import("/src/render/display_scene.js");
      const {createCanvasViewportHost}=await import("/src/render/canvas/canvas_viewport_host.js");
      const model=providerDesignToDocument(info,modules);
      const workspace=await buildModuleWorkspace({module:model.model.modules.find(module=>module.name==="adapter_top"),moduleLibrary:model.model.modules,
        graphOverrides:providerModuleGraphOverrides(modules.find(module=>module.canonicalId==="adapter_top")),layoutProvider:new AnchorLayeredLayoutProvider(),presentationPolicy:{connectionMode:"bus"}});
      const svg=renderSvgScene(workspace.scene);const parsed=new DOMParser().parseFromString(svg,"image/svg+xml");
      if(parsed.querySelector("parsererror"))throw new Error("Exported SVG was invalid XML");
      const viewport=document.createElement("div");Object.assign(viewport.style,{position:"fixed",inset:"20px",width:"1100px",height:"800px",background:"white",zIndex:"99999"});
      const mount=document.createElement("div");viewport.append(mount);document.body.append(viewport);
      let host;const warnings=[];
      const painted=await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(new Error("Yosys Canvas paint timed out")),15000);
        host=createCanvasViewportHost({mountElement:mount,viewportElement:viewport,displayScene:getDisplayScene(workspace.scene),
          onPaintComplete:result=>{clearTimeout(timer);resolve(result);},onError:reject,onWarning:error=>warnings.push(error.message)});
      });
      window.__yosysCanvasTestHost=host;
      if(warnings.length)throw new Error("Yosys Canvas warnings: "+warnings.join(","));
      return {svgNodes:parsed.querySelectorAll(".node").length,canvasNodes:painted.visibleNodeCount};
    },{info,modules});
    assert.ok(result.svgNodes>0&&result.canvasNodes>0);
    await page.screenshot({path:join(output,"canvas.png")});
    await page.evaluate(()=>window.__yosysCanvasTestHost.dispose());
    const shell=await shellBrowserEvidence(browser,providerUrl,providerToken,providerProcess,providerRecords);
    return {...result,...shell};
  }finally{await browser?.close();server.kill();await serverClosed;}
}

async function shellBrowserEvidence(browser,providerUrl,providerToken,providerProcess,providerRecords,identityOnly=false){
  const wrapper=join(output,"start_provider_gui.sh"),script=join(output,"selection_shell.tcl"),stateFile=join(output,"selection_shell.state");
  await writeFile(wrapper,await readFile(join(root,"examples/yosys_adapter/start_provider_gui.sh"),"utf8"),{mode:0o700});
  await writeFile(script,`source $::env(NGB_TEST_HELPER)\nsource $::env(NGB_TEST_SELECTION_BRIDGE)\n`+
    `set url [::ngb::StartGui -binary $::env(NGB_TEST_WRAPPER) -state $::env(NGB_TEST_STATE) -headless 1]\n`+
    `::yosys_ngb::Attach $::env(NGB_TEST_STATE) stdout\nputs "SHELL_READY $url"\nflush stdout\n`+
    `proc observe {state event} {::yosys_ngb::Forward $state $event; puts "CALLBACK [dict get $event eventId]"; flush stdout}\n`+
    `::ngb::OnSelection $::env(NGB_TEST_STATE) [list observe $::env(NGB_TEST_STATE)]\n`+
    `proc finish {} {set ::done 1}\nfileevent stdin readable {if {[gets stdin line] >= 0} {switch -- $line {stop {finish} disconnect {::ngb::SelectionFailure $::env(NGB_TEST_STATE) {Injected transport loss} {} 0; puts STREAM_DISCONNECTED; flush stdout} reconnect {::ngb::OpenSelection $::env(NGB_TEST_STATE); puts STREAM_RECONNECTED; flush stdout}}}}\n`+
    `set deadline [after 30000 finish]\nvwait ::done\nafter cancel $deadline\n::yosys_ngb::Detach $::env(NGB_TEST_STATE)\n::ngb::gui_stop\n`);
  const shell=spawn(process.env.NGB_TCLSH||"tclsh",[script],{cwd:root,env:{...process.env,NGB_PROVIDER_TOKEN:providerToken,
    NGB_PROVIDER_URL:providerUrl,NGB_NODE_BINARY:process.execPath,NGB_SERVE_SCRIPT:join(root,"tools/serve.mjs"),
    NGB_TEST_WRAPPER:wrapper,NGB_TEST_STATE:stateFile,NGB_TEST_HELPER:join(root,"tools/eda/ngb.tcl"),
    NGB_TEST_SELECTION_BRIDGE:join(root,"examples/yosys_adapter/selection_bridge.tcl"),NGB_LOG_DIR:join(output,"shell_logs")},stdio:["pipe","pipe","pipe"]});
  const closed=new Promise(resolve=>shell.once("close",resolve));let buffer="",pairUrl="",stderr="",forwarded=0;
  const forwardedMessages=[],callbackIds=[],streamNotices=[];
  shell.stdin.on("error",()=>{});
  shell.stdout.on("data",chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf("\n"))>=0){
    const line=buffer.slice(0,end);buffer=buffer.slice(end+1);
    if(line.startsWith("SHELL_READY "))pairUrl=line.slice(12).trim();
    if(line.startsWith("CALLBACK "))callbackIds.push(Number(line.slice(9)));
    if(line.startsWith("STREAM_"))streamNotices.push(line);
    if(line.startsWith("{")){
      try {const value=JSON.parse(line);if(value.op==="select"){providerProcess.stdin.write(line+"\n");forwardedMessages.push(value);forwarded++;}}
      catch { /* Non-protocol shell summaries are not owner commands. */ }
    }
  }});
  observeBackend(shell, identityOnly ? "identity" : "shell");
  shell.stderr.on("data",chunk=>{stderr=(stderr+chunk).slice(-6000);});
  let page,audit;
  try{
    await until(()=>pairUrl,"Tcl managed provider GUI startup");
    page=await browser.newPage({viewport:{width:1440,height:980}});
    const errors=[];page.on("pageerror",error=>errors.push(error.message));
    await observePage(page, identityOnly ? "identity" : "adapter");
    await page.goto(pairUrl);
    const cell=page.locator('#schematicMount [data-node-id="cell:u_left"]');
    await cell.waitFor({state:"visible",timeout:15000});
    await sleep(250);await cell.click();
    const selected=await providerRecords.wait(record=>record.event==="control.completed"&&String(record.id).startsWith("shell-selection-"));
    assert.ok(forwarded>0);assert.equal(selected.result.design.num_cells,1);
    if(identityOnly){
    const scalarPoint=await page.evaluate(netName=>{
      for(const path of document.querySelectorAll('#schematicMount .edge .wire-hit-area')){
        if(path.closest('.edge')?.dataset.net!==netName)continue;
        const matrix=path.getScreenCTM();
        if(!matrix)continue;
        for(let i=1;i<20;i++){
          const point=path.getPointAtLength(path.getTotalLength()*i/20),screen=new DOMPoint(point.x,point.y).matrixTransform(matrix);
          if(document.elementFromPoint(screen.x,screen.y)?.closest('.edge')?.dataset.net===netName)return {x:screen.x,y:screen.y};
        }
      }
      return null;
    },'\\sig[3:0]');
    if(!scalarPoint){
      await writeFile(join(output,'escaped_wire_diagnostic.json'),JSON.stringify(await page.evaluate(()=>({
        nets:[...new Set([...document.querySelectorAll('#schematicMount .edge')].map(e=>e.dataset.net))],
        pathCount:document.querySelectorAll('#schematicMount .wire-hit-area').length,
        module:document.querySelector('#moduleHierarchyCurrent')?.textContent
      })),null,2));
      await page.screenshot({path:join(output,'escaped_wire_missing.png')});
    }
    assert.ok(scalarPoint,"Independent escaped scalar has a selectable physical wire");
    await page.mouse.click(scalarPoint.x,scalarPoint.y);
    const scalarTicket=await until(()=>forwardedMessages.find(value=>Buffer.from(value.objectHex,'hex').toString()==='sig[3:0]'),'escaped scalar GUI owner');
    const scalar=await providerRecords.wait(record=>record.id===scalarTicket.id&&record.event==='control.completed');
    assert.equal(scalar.result.design.num_wires,1);
    assert.equal(scalarTicket.provenance.kind,'net');
    assert.equal(scalarTicket.provenance.uiLocalId,'\\sig[3:0]');
    await page.screenshot({path:join(output,'escaped_scalar_gui.png')});
    const graphAt=async(moduleName,occurrencePath)=>{
      const response=await fetch(providerUrl+'/rpc',{method:'POST',headers:{authorization:'Bearer '+providerToken,'content-type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:'blackbox-facts',method:'design.getModuleGraph',params:{designId:'yosys-reference',revision:3,
          rootModuleName:'adapter_top',moduleName,occurrencePath,includeLeafCells:true}})});
      const value=normalizeProviderResponse('design.getModuleGraph',await response.json());assert.ok(!value.error);return value.result;
    };
    const topFacts=await graphAt('adapter_top',[]),blackboxFacts=topFacts.cells.find(cell=>cell.canonicalId==='u_blackbox');
    assert.equal(blackboxFacts.blackbox,true);assert.equal(blackboxFacts.isHinst,true);
    const blackboxInterface=await graphAt(blackboxFacts.moduleName,['u_blackbox']);assert.equal(blackboxInterface.cells.length,0);
    assert.deepEqual(blackboxFacts.pins.find(pin=>pin.canonicalId==='D').range,{msb:4,lsb:0});
    const blackboxPin=page.locator('#schematicMount [data-node-id="cell:u_blackbox"] circle[data-pin-name="D"]').first();
    const hit=await blackboxPin.evaluate(element=>({nodeId:element.closest('[data-node-id]').dataset.nodeId,
      tag:element.tagName,pinName:element.dataset.pinName,terminalId:element.dataset.terminalId}));
    const beforeBlackbox=await page.locator('#moduleHierarchyCurrent').innerText();
    diagnosticStep(page, "blackbox");
    await blackboxPin.dblclick();await sleep(250);
    assert.equal(await page.locator('#moduleHierarchyCurrent').innerText(),beforeBlackbox);
    assert.ok(await page.locator('#schematicMount [data-node-id="cell:u_left"]').count());
    if(!await page.locator('#processLogList').isVisible())await page.locator('#toggleProcessLogButton').click();
    const warning=page.locator('#processLogList li').filter({hasText:'hierarchy.pin-unresolved'}).last();
    await warning.locator('summary').click();
    const warningDetails=JSON.parse(await warning.locator('pre').textContent());
    assert.equal(warningDetails.reason,'blackbox');assert.equal(warningDetails.outcome,'previous-workspace-retained');
    assert.equal(warningDetails.documentRevision,3);assert.equal(warningDetails.operation,'hierarchy.step');
    await page.screenshot({path:join(output,'blackbox_pin_retained.png')});
    diagnosticStep(page, null);
    await page.locator('#closeProcessLogButton').click();
    const connectionMode=page.locator('#netlistConnectionModeSelect');
    for(const menu of await connectionMode.locator('xpath=ancestor::details').all()){
      if(!await menu.evaluate(element=>element.open))await menu.locator(':scope > summary').click();
    }
    await connectionMode.selectOption('bus');
    await page.locator('#schematicMount [data-node-id^="bus-port:"]').first().waitFor();
    const managedUrl=new URL(pairUrl),pairToken=new URLSearchParams(managedUrl.hash.slice(1)).get('ngb');
    audit=subscribe(managedUrl.origin+'/api/workbench/events?topics=selection',pairToken,0,value=>value);await audit.opened;
    const taps=[];
    for(const [net,canonicalId,left,right] of [['a[7:4]','a',7,4],['hi[3:0]','hi',3,0]]){
      const tap=page.locator('#schematicMount [data-bus-tap-net='+JSON.stringify(net)+']').first();
      assert.equal(await tap.getAttribute('data-tap-range'),'['+left+':'+right+']');
      const before=forwardedMessages.length;
      await tap.locator('.bus-adapter-junction').click();
      const ticket=await until(()=>forwardedMessages.slice(before).find(value=>
        Buffer.from(value.objectHex,'hex').toString()===canonicalId),'bus tap GUI owner '+net);
      const selectedTap=await providerRecords.wait(record=>record.id===ticket.id&&record.event==='control.completed');
      const expectedSpan={signalId:canonicalId,left,right};
      assert.deepEqual(ticket.provenance.signalSpan,expectedSpan);
      assert.deepEqual(selectedTap.result.requestedSignalSpan,expectedSpan);
      assert.equal(selectedTap.result.design.num_wires,1);
      const event=await until(()=>audit.events.find(value=>value.sourceScope?.reference?.canonicalId===canonicalId&&
        value.sourceScope.reference.signalSpan?.left===left),'bus tap selection SSE '+net);
      assert.deepEqual(event.sourceScope.reference.signalSpan,expectedSpan);
      taps.push({clickedNet:net,tapLabel:'['+left+':'+right+']',
        uiObjectRef:event.objectRef,providerReference:event.sourceScope.reference,
        selectedWires:selectedTap.result.design.num_wires,requestedSignalSpan:selectedTap.result.requestedSignalSpan});
    }
    await page.screenshot({path:join(output,'cross_tap_gui.png')});
    assert.deepEqual(errors,[]);
    return {sourceRevision:scalarTicket.provenance.documentRevision,escapedScalarGuiSelectedWires:scalar.result.design.num_wires,
      uiObjectRef:{kind:scalarTicket.provenance.uiKind,localId:scalarTicket.provenance.uiLocalId},
      providerReference:{kind:scalarTicket.provenance.kind,canonicalId:Buffer.from(scalarTicket.objectHex,'hex').toString()},
      blackboxPin:{hit,blackbox:true,moduleName:blackboxFacts.moduleName,implementationCells:0,formalRange:{msb:4,lsb:0},warningDetails},
      busInterval:taps[0],crossTap:{...taps[1],sourceRange:[3,0],targetPin:'A',targetRange:[7,4]}};
    }
    const managedUrl=new URL(pairUrl),pairToken=new URLSearchParams(managedUrl.hash.slice(1)).get('ngb');
    audit=subscribe(managedUrl.origin+'/api/workbench/events?topics=selection',pairToken,0,value=>value);await audit.opened;
    shell.stdin.write('disconnect\n');await until(()=>streamNotices.includes('STREAM_DISCONNECTED'),'Tcl stream disconnect');
    const callbackCount=callbackIds.length,previousEvent=audit.events.at(-1)?.eventId||0,replayIds=[];
    for(const name of ['u_repeat','u_small']){
      await page.locator('#schematicMount [data-node-id="cell:'+name+'"] .node-shape').first().click();
      const event=await until(()=>audit.events.find(value=>value.eventId>previousEvent&&value.objectRef?.localId===name),'disconnected actual click '+name);
      replayIds.push(event.eventId);
    }
    assert.equal(callbackIds.length,callbackCount,'Disconnected Tcl receives no live callbacks');
    shell.stdin.write('reconnect\n');
    await until(()=>replayIds.every(id=>callbackIds.includes(id)),'Tcl Last-Event-ID replay of actual clicks');
    await sleep(200);
    assert.ok(replayIds.every(id=>callbackIds.filter(value=>value===id).length===1),'Replayed real clicks invoke Tcl once each');
    audit.close();audit=null;
    await page.getByRole("button",{name:"Snapshots",exact:true}).click();
    const dialog=page.getByRole("dialog",{name:"Live Snapshot Compare"});
    await dialog.locator('[data-snapshot-revision="right"] option[value="6"]').waitFor({state:"attached"});
    await dialog.locator('[data-snapshot-revision="left"]').selectOption("3");
    await dialog.locator('[data-snapshot-revision="right"]').selectOption("6");
    await dialog.locator("[data-snapshot-module]").fill("adapter_top");
    await dialog.locator("[data-snapshot-root]").fill("adapter_top");
    await dialog.locator("[data-snapshot-advanced] summary").click();
    await dialog.locator("[data-snapshot-occurrence]").fill("[]");
    await dialog.locator("[data-snapshot-compare]").click();
    await page.waitForFunction(()=>document.querySelector("[data-snapshot-status]")?.textContent==="Snapshot pair ready",{},{timeout:20000});
    await page.locator("#toggleMappingButton").click();
    const source=page.locator("[data-mapping-source]");await source.waitFor({state:"visible"});
    assert.match(await source.textContent(),/Provider Mapping/);
    const restructured=page.locator('[data-mapping-kind="restructured"] [data-mapping-group]');
    const restructuredGroups=await restructured.count();assert.ok(restructuredGroups>0);
    assert.equal(await page.locator("[data-slack-delta]").count(),0,"Yosys does not invent an STA comparison");
    await page.locator("#closeMappingButton").click();
    const recordsBefore=providerRecords.events.length;
    await page.locator('#leftSchematicMount [data-node-id="cell:u_left"] .node-shape').first().click();
    const stale=await providerRecords.wait(record=>record.event==="control.failed"&&String(record.id).startsWith("shell-selection-")&&
      providerRecords.events.indexOf(record)>=recordsBefore);
    assert.equal(stale.code,"STALE_REVISION","Actual historical Compare clicks cannot select a live same-name object");
    const rightBefore=providerRecords.events.length;
    await page.locator('#rightSchematicMount [data-node-id="cell:u_left"] .node-shape').first().click();
    const current=await providerRecords.wait(record=>record.event==="control.completed"&&String(record.id).startsWith("shell-selection-")&&
      providerRecords.events.indexOf(record)>=rightBefore);
    assert.equal(current.result.design.num_cells,1,"The current Compare side retains its actual source identity");
    await page.screenshot({path:join(output,"snapshot_compare_proc_abc.png")});
    audit=subscribe(managedUrl.origin+'/api/workbench/events?topics=selection',pairToken,0,value=>value);await audit.opened;
    const exited=spawn(process.execPath,[join(root,'tools/serve.mjs'),'cmd','--state-file',stateFile,'compare','exit'],
      {cwd:root,env:{...process.env,NGB_LOG_DIR:join(output,'shell_logs')},stdio:['ignore','pipe','pipe']});
    let exitOutput='',exitError='';
    exited.stdout.on('data',bytes=>exitOutput+=bytes);exited.stderr.on('data',bytes=>exitError+=bytes);
    await new Promise(resolve=>exited.once('close',resolve));
    const exitReceipt=JSON.parse(exitOutput||exitError);assert.equal(exitReceipt.status,'committed');
    const singleCell=page.locator('#schematicMount [data-node-id="cell:u_left"] .node-shape').first();
    await singleCell.waitFor({state:'visible'});
    const singleBefore=forwardedMessages.length;
    await singleCell.click();
    const singleEvent=await until(()=>audit.events.find(value=>value.objectRef?.localId==='u_left'&&value.side===null),
      'actual Single selection after Compare exit');
    const singleTicket=await until(()=>forwardedMessages.slice(singleBefore).find(value=>
      Buffer.from(value.objectHex,'hex').toString()==='u_left'),'Single source forwarding after Compare exit');
    assert.equal(singleEvent.side,null);assert.equal(singleTicket.provenance.side,null);
    assert.equal(singleTicket.provenance.documentRevision,singleEvent.documentRevision);
    assert.equal(singleEvent.sourceScope.sourceRevision,singleEvent.documentRevision);
    await page.screenshot({path:join(output,'compare_exit_single_selection.png')});
    assert.deepEqual(errors,[]);assert.ok(!stderr.includes(providerToken));
    return {tclSelection:true,yosysSelectedCells:selected.result.design.num_cells,
      actualClickReplay:{eventIds:replayIds,duplicates:0,collectionKeptAliveByAuditSubscriber:true},liveProviderGui:true,
      snapshotCompare:{fromRevision:3,toRevision:6,source:"provider",restructuredGroups,timingAvailable:false,
        historicalSelectionRejected:stale.code,currentSideSelectedCells:current.result.design.num_cells},
      compareExitSingle:{side:singleEvent.side,documentRevision:singleEvent.documentRevision,objectRef:singleEvent.objectRef,
        sourceScope:singleEvent.sourceScope,forwardedSide:singleTicket.provenance.side}};
  }finally{
    audit?.close();await page?.close();if(shell.exitCode===null&&!shell.stdin.destroyed)shell.stdin.end("stop\n");
    await Promise.race([closed,sleep(5000).then(()=>shell.kill())]);
    await closed;
  }
}
