import assert from "node:assert/strict";
import test from "node:test";
import { createAppState, createCompareState } from "../../src/app/appState.js";
import { createProviderSnapshotView } from "../../src/app/provider_snapshot_view.js";
import { createProviderSnapshotCommands } from "../../src/app/provider_snapshot_commands.js";
import { createCompareViewSessionBridge } from "../../src/app/compare_view_session_bridge.js";
import { createSingleViewSessionBridge } from "../../src/app/single_view_session_bridge.js";
import { readNetlistViewSource } from "../../src/app/compare_source_scope.js";
import { prepareCompareWorkspace, assembleCompareWorkspace } from "../../src/app/compareWorkspace.js";
import { createDocumentStore } from "../../src/application/document_store.js";
import { createViewSessionStore } from "../../src/application/view_session_store.js";
import { createArtifactStore } from "../../src/application/artifact_store.js";
import { createJobCoordinator } from "../../src/application/job_coordinator.js";
import { createWorkspaceExecution } from "../../src/application/workspace_execution.js";
import { createProviderSnapshotCompare } from "../../src/application/provider_snapshot_compare.js";
import { providerDesignToDocument } from "../../src/domains/netlist/provider_ir_adapter.js";
import { compareMappedModules } from "../../src/domains/netlist/mapping_compare.js";
import { registerProviderModuleSource, getProviderModuleSource } from "../../src/domains/netlist/provider_source_registry.js";
import { createMockMappingModule, createMockCellMapping } from "../../tools/mock_provider_mapping_fixture.mjs";
import { createProcessLog } from "../../src/app/processLog.js";
import { makePickerDocument } from "../helpers/server_picker_dom.js";

const sides = ["left", "right"], scope = sourceRevision => ({ designId: "mock-chip", sourceRevision,
  moduleName: "mapping_top", rootModuleName: "mapping_top", occurrencePath: [] });
const turn = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => {resolve=a;reject=b;}); return {promise,resolve,reject}; };

function harness(t) {
  const dom = makePickerDocument(), previousDocument = globalThis.document; globalThis.document = dom.document;
  t.after(() => { if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument; });
  const state = createAppState(), documents = createDocumentStore(), sessions = createViewSessionStore(), artifacts = createArtifactStore();
  function makeDocument(revision, documentId) {
    return providerDesignToDocument({ designId: "mock-chip", sourceRevision: revision, topModules: ["mapping_top"], moduleCount: 1,
      updatedAt: `2026-12-11T00:00:0${revision}Z` }, [createMockMappingModule(revision)], { documentId });
  }
  const single = documents.open(makeDocument(1, "single-kept")); state.document = single; state.design = { modules: single.model.modules };
  state.currentModule = single.model.modules[0]; state.sourceIdentity = "single-kept-source";
  state.transform = {x:23,y:-11,scale:1.75}; state.selectedNodeId = "cell:keep";
  sessions.create({sessionId:"single:primary",documentId:single.documentId,unitId:"mapping_top",domainId:"netlist"});
  const jobs = createJobCoordinator({ documents, sessions, artifacts }), execution = createWorkspaceExecution({jobs, artifacts});
  const bridge = createCompareViewSessionBridge({state, getDocumentId:()=>single.documentId, sessions});
  const singleBridge = createSingleViewSessionBridge({state,getDocumentId:()=>single.documentId,sessions});
  const elements = Object.fromEntries(["comparePanel","compareMount","mount","leftMount","rightMount","canvas"].map(key=>[key,dom.document.createElement("div")]));
  Object.assign(elements,{compareButton:dom.document.createElement("button")});
  for(const key of ["leftModuleSelect","rightModuleSelect","compareOutputSelect","netlistConnectionModeSelect","compareLayoutSelect"])
    elements[key]=dom.document.createElement("select");
  for(const key of ["syncCompareInput","syncCompareSelectionInput","syncCompareFocusInput","coneDepthInput"])
    elements[key]=dom.document.createElement("input");
  elements.canvas.getBoundingClientRect=()=>({x:0,y:0,width:1200,height:800});
  elements.comparePanel.hidden=true; elements.compareMount.hidden=true; elements.compareButton.textContent="Compare";
  const renderer = { mode:"normal", gate:null, stages:[], displays:{left:"old-left",right:"old-right"}, discarded:0 };
  const controls = { buildGate:null, buildFailure:null, layoutFailure:null, refreshFailure:null, inputs:[], leases:[], serial:0 }, logs=[], processLog=createProcessLog();
  const provider = {id:"native-layered",executionMode:"async"};
  const presentation = { async stage(rows,current,_unused,options) {
    renderer.stages.push({rows,current,options});
    if(renderer.gate)await renderer.gate.promise;
    if(renderer.mode==="prepare-failure")throw renderer.error;
    const old = {...renderer.displays}; let undo,installed=false;
    return { install() {
      if(!current())return false;
      try {
        undo=options.commitState(); renderer.displays.left=rows[0].workspace;
        if(renderer.mode==="second-view-failure")throw renderer.error;
        renderer.displays.right=rows[1].workspace;installed=true;return true;
      }catch(error){renderer.displays=old;undo?.();throw error;}
    }, discard(){renderer.discarded++;if(!installed){renderer.displays=old;undo?.();}} };
  }};
  const view = createProviderSnapshotView({state,getElements:()=>elements,presentation,analyze:compareMappedModules,
    workspace:{createState:createCompareState,prepare:prepareCompareWorkspace,assemble:assembleCompareWorkspace,
      identity:{compare:()=>JSON.stringify([state.document.documentId,state.compare.active,state.compare.leftModuleName,state.compare.rightModuleName])},
      async buildSide(options){
        controls.inputs.push(options);if(controls.buildGate)await controls.buildGate.promise;
        if(controls.buildFailure&&options.side==="right")throw controls.buildFailure;
        // Layout/renderer geometry is controlled; real IR projection and job
        // artifacts still run through the shared Compare/workspace boundaries.
        return {fullGraph:options.fullGraph,autoGraph:options.fullGraph,graph:options.fullGraph,scene:{graph:options.fullGraph}};
      }},
    services:{getCurrentLayoutProvider:()=>provider,viewSessions:sessions,workspaceJobs:jobs,workspaceExecution:execution,compareViewSessions:bridge,singleViewSession:singleBridge,
      renderGeneration:{begin(){if(controls.refreshFailure)throw controls.refreshFailure;} }},
    actions:{applyCompareLayout(){if(controls.layoutFailure)throw controls.layoutFailure;}}});
  const manager=createProviderSnapshotCompare({
    async loadSnapshot(value,request){
      const document=documents.open(makeDocument(value.sourceRevision,`${request.requestId}:${request.context.side}:${++controls.serial}`));
      const detach=document.model.modules.map(module=>registerProviderModuleSource(module,{client:{request(){}},info:document.model.provider,
        documentId:document.documentId,signal:request.signal,isCurrent:request.isCurrent,availableRevision:()=>value.sourceRevision}));
      const lease={document,scope:value,request,released:false,release(){this.released=true;detach.forEach(fn=>fn());jobs.cancelDocument(document.documentId);
        sessions.closeByDocument(document.documentId);documents.close(document.documentId);}};
      lease.sourceBefore=JSON.stringify(document);controls.leases.push(lease);return lease;
    },loadMapping:({from,to})=>createMockCellMapping(from,to),port:{preparePair:view},
    logProcess(level,phase,message,details){logs.push({level,details});processLog.append({level,phase,message,details});}
  });
  const initialCompare=state.compare, before=JSON.stringify(single), singleTransform=state.transform;
  const open=(options={})=>manager.open({from:scope(1),to:scope(2),isCurrent:()=>state.document===single, ...options});
  t.after(async()=>{await manager.dispose();for(const document of documents.list())jobs.cancelDocument(document.documentId);});
  function assertSingle(){assert.equal(state.document,single);assert.equal(JSON.stringify(single),before);assert.equal(state.transform,singleTransform);
    assert.equal(state.selectedNodeId,"cell:keep");assert.equal(documents.get(single.documentId),single);}
  return {state,documents,sessions,jobs,artifacts,bridge,elements,renderer,controls,manager,open,logs,processLog,initialCompare,assertSingle};
}

test("snapshot view installs same-canonical modules with independent real documents, jobs and bridge scopes",async t=>{
  const h=harness(t),gate=deferred();h.renderer.gate=gate;
  const progress=[];
  const pending=h.open({onProgress:value=>progress.push(value)});await turn();
  assert.deepEqual(progress.slice(0,2).map(p=>p.side),["left","right"]);
  assert.ok(progress.some(p=>p.phase==="layout"));
  assert.equal(progress.at(-1).phase,"render");
  assert.equal(h.state.compare,h.initialCompare);assert.equal(h.sessions.get("compare:left"),null);
  assert.equal(h.renderer.displays.left,"old-left");assert.equal(h.renderer.displays.right,"old-right");
  assert.equal(h.controls.inputs.length,2);
  for (const [index, row] of h.renderer.stages[0].rows.entries()) {
    const side = sides[index], input = h.controls.inputs[index];
    assert.equal(row.side, side);
    assert.equal(row.context.sessionId, `compare:${side}`);
    assert.equal(row.context.documentId, input.sideDocuments[side].documentId);
    assert.equal(row.context.documentRevision, input.sideDocuments[side].sourceRevision);
    assert.equal(row.context.unitId, input.module.name);
    assert.ok(row.context.requestId && row.context.jobId);
    assert.equal(row.context.jobId, input.jobId);
  }
  assert.deepEqual(h.controls.inputs.map(row=>[row.side,row.sideDocuments[row.side].sourceRevision,row.sideArtifactIdentities[row.side].sourceRevision]),[["left",1,1],["right",2,2]]);
  gate.resolve();const result=await pending;assert.equal(result.status,"committed",result.error?.stack);
  const [left,right]=sides.map(side=>readNetlistViewSource(h.state,side));
  assert.notEqual(left.document.documentId,right.document.documentId);assert.equal(left.scope.moduleName,right.scope.moduleName);
  assert.equal(left.scope.sourceRevision,1);assert.equal(right.scope.sourceRevision,2);
  assert.equal(left.modules[0].cells.length,6);assert.equal(right.modules[0].cells.length,7);
  assert.notEqual(left.modules,right.modules);assert.equal(h.bridge.readState("left").documentId,left.document.documentId);
  assert.equal(h.bridge.readState("right").documentId,right.document.documentId);
  assert.ok(h.state.compare.analysis.mapping.changes.restructured.length);
  for(const lease of h.controls.leases)assert.equal(JSON.stringify(lease.document),lease.sourceBefore,"Pure jobs and view installation cannot mutate retained source IR");
  assert.equal(new Set(h.controls.inputs.map(row=>row.jobId)).size,2,"Both computations have their own real JobCoordinator identity");
  assert.deepEqual(h.artifacts.list(),[],"Temporary candidate artifacts are released after paired publication");
  assert.ok(h.sessions.list().every(session=>!session.sessionId.startsWith("snapshot-candidate:")));
  h.assertSingle();assert.deepEqual(h.logs,[]);
});

test("cancelled jobs cannot stage late candidate work or mutate the previous canvas/session",async t=>{
  const h=harness(t),gate=deferred(),controller=new AbortController();h.controls.buildGate=gate;
  const pending=h.open({signal:controller.signal});await turn();controller.abort();
  assert.deepEqual(await pending,{status:"cancelled"});gate.resolve();await turn();
  assert.equal(h.renderer.stages.length,0);assert.equal(h.state.compare,h.initialCompare);
  assert.equal(h.documents.list().length,1);assert.equal(h.artifacts.list().length,0);
  assert.ok(h.controls.leases.every(lease=>lease.released));assert.deepEqual(h.logs,[]);h.assertSingle();
});

test("second-side computation failure preserves the original error and cleans both temporary sources",async t=>{
  const h=harness(t),error=new Error("right computation failed",{cause:new Error("original job cause")});h.controls.buildFailure=error;
  const result=await h.open();assert.equal(result.status,"failed");assert.equal(result.error,error);
  assert.equal(h.state.compare,h.initialCompare);assert.equal(h.renderer.stages.length,0);
  assert.ok(h.controls.leases.every(lease=>lease.released));assert.equal(h.documents.list().length,1);
  assert.ok(h.sessions.list().every(session=>!session.sessionId.startsWith("snapshot-candidate:")));
  assert.equal(h.logs.length,1);assert.equal(h.logs[0].details.error,error);assert.match(h.processLog.toJsonLines(),/original job cause/);h.assertSingle();
});

for(const mode of ["prepare-failure","second-view-failure","state-failure"])test(`snapshot ${mode} rolls back state, live sessions, controls and both controlled mounts`,async t=>{
  const h=harness(t);assert.equal((await h.open()).status,"committed");
  h.bridge.dispatch("left",{type:"viewport.set",viewport:{x:10,y:7,scale:1.2}});
  const compare=h.state.compare,oldDisplays={...h.renderer.displays},oldSessions=sides.map(side=>h.bridge.readState(side));
  const pressed=h.elements.compareButton.getAttribute("aria-pressed"),error=new Error("candidate installation failed",{cause:new Error("original renderer cause")});
  if(mode==="state-failure")h.controls.layoutFailure=error;else{h.renderer.mode=mode;h.renderer.error=error;}
  const result=await h.open();assert.equal(result.status,"failed");assert.equal(result.error,error);
  assert.equal(h.state.compare,compare);assert.deepEqual(h.renderer.displays,oldDisplays);
  assert.deepEqual(sides.map(side=>h.sessions.get(`compare:${side}`)),oldSessions);
  assert.equal(h.elements.compareButton.getAttribute("aria-pressed"),pressed);
  assert.ok(h.controls.leases.slice(0,2).every(lease=>!lease.released&&lease.request.isCurrent()));
  assert.ok(h.controls.leases.slice(2).every(lease=>lease.released));
  assert.equal(h.logs.length,1);assert.equal(h.logs[0].details.error,error);h.assertSingle();
});

test("an obsolete staged pair discards once and leaves the previous installed leases alive",async t=>{
  const h=harness(t);await h.open();const compare=h.state.compare,gate=deferred();h.renderer.gate=gate;
  const pending=h.open();await turn();await h.manager.cancel();assert.deepEqual(await pending,{status:"cancelled"});
  gate.resolve();await turn();
  assert.equal(h.state.compare,compare);assert.ok(h.controls.leases.slice(0,2).every(lease=>!lease.released));
  assert.ok(h.controls.leases.slice(2).every(lease=>lease.released));assert.equal(h.renderer.discarded,1);assert.deepEqual(h.logs,[]);h.assertSingle();
});

test("post-install refresh failure is one warning and keeps the new source leases current until close",async t=>{
  const h=harness(t),error=new Error("render generation failed",{cause:new Error("original refresh cause")});h.controls.refreshFailure=error;
  const result=await h.open({isCurrent:()=>h.state.compare===h.initialCompare});
  assert.equal(result.status,"committed");assert.equal(result.partial,true);assert.equal(result.error,error);
  assert.equal(h.logs.length,1);assert.equal(h.logs[0].level,"warning");assert.equal(h.logs[0].details.code,"compare.snapshot-presentation-partial");
  assert.equal(h.logs[0].details.outcome,"committed");assert.equal(h.logs[0].details.error,error);
  for(const side of sides){const source=readNetlistViewSource(h.state,side);const capability=getProviderModuleSource(source.modules[0]);
    assert.ok(capability.isCurrent());assert.equal(capability.signal.aborted,false);assert.equal(h.documents.get(source.document.documentId),source.document);}
  assert.ok(h.controls.leases.every(lease=>!lease.released));h.assertSingle();
  await h.manager.close();assert.ok(h.controls.leases.every(lease=>lease.released));assert.equal(h.documents.list().length,1);
  assert.match(h.processLog.toJsonLines(),/original refresh cause/);
});

test("disposing a superseded snapshot control cannot cancel the replacement source catalogue",async t=>{
  const h=harness(t),gate=deferred();let captured;
  const createElement=globalThis.document.createElement;
  globalThis.document.createElement=tag=>{const node=createElement(tag);node.remove=()=>{node.isConnected=false;};return node;};
  h.elements.comparePanel.ownerDocument=globalThis.document;
  const commands=createProviderSnapshotCommands({state:h.state,getElements:()=>h.elements,actions:{},presentation:{},
    services:{logProcess(){}},workspace:{createState:createCompareState,prepare:prepareCompareWorkspace,assemble:assembleCompareWorkspace,
      buildSide(){},identity:{single:()=>"single",compare:()=>"compare"}}});
  function config(id){const parent=globalThis.document.createElement("div");parent.ownerDocument=globalThis.document;
    return {parent,info:{designId:"mock-chip",sourceRevision:1},capabilities:{capabilities:["revisionSnapshots"]},
      readView:()=>({moduleName:"mapping_top",rootModuleName:"mapping_top",occurrencePath:[]}),
      createClient:()=>({request(_method,_params,options){captured={id,signal:options.signal};return gate.promise;},close(){}})};}
  const old=commands.attach(config("old")),current=commands.attach(config("current"));
  const pending=commands.list();assert.equal(captured.id,"current");old();
  assert.equal(captured.signal.aborted,false,"Old UI cleanup must only cancel its own source configuration");
  gate.resolve({snapshots:[],truncated:false,currentRevision:1});await pending;current();commands.close();
});
