import assert from "node:assert/strict";
import test from "node:test";
import { createWorkbenchActivity } from "../../src/application/workbench_activity.js";
import { createProviderHierarchy, PROVIDER_HIERARCHY_POLICY } from "../../src/application/provider_hierarchy.js";
import { createProcessLog } from "../../src/app/processLog.js";

const info={designId:"chip",sourceRevision:4,topModules:["top","second"],moduleCount:3};
const modules=[{name:"top",displayName:"Top",cells:[{isHinst:true,type:"child"}]},
  {name:"second",displayName:"Second",cells:[{isHinst:true,type:"child"}]},{name:"child",cells:[]}];
function row(name,path=[],childCount=0){return {canonicalId:name,displayName:name,escaped:name.includes("/"),moduleName:"child",
  canonicalPath:[...path,name],childCount,leafCount:2,isCycle:false,parameterBinding:[]};}
function result(root,path=[],nodes=[row("u/slash[0]",path)],nextCursor=null){return {designId:"chip",sourceRevision:4,rootModuleName:root,nodes,truncated:nextCursor!==null,nextCursor};}
function harness(query,extra={}){const calls=[],logs=[];const source=createProviderHierarchy({info,modules,...extra,
  client:{request(method,params,options){calls.push({method,params,options});return query?query(params,options):Promise.resolve(result(params.rootModuleName,params.parentOccurrencePath));}},
  reportFailure:(error,details)=>logs.push({error,details})});return {source,calls,logs};}

test("independent hierarchy requests share status without replacing a foreground job or each other", async () => {
  const events = [], pending = [];
  const activity = createWorkbenchActivity({delayMs:0, onCancelled:item => events.push(item)});
  const foreground = activity.begin({operation:"provider.load"});
  const h = harness(() => new Promise((resolve,reject) => pending.push({resolve,reject})),
    {activity,context:{documentId:"doc",sessionId:"tree"}});
  const first = h.source.loadChildren("top",[]);
  const initial = activity.snapshot().background.activityId;
  assert.equal(h.source.loadChildren("top",[]),first);
  const other = h.source.loadChildren("second",[]);
  const background = activity.snapshot().background;
  assert.equal(background.phase,"fetching");
  assert.notEqual(background.activityId,initial);
  activity.cancel(background.activityId);
  assert.equal(h.calls[1].options.signal.aborted,true);
  assert.equal(activity.snapshot().background.activityId,initial);
  assert.equal(events[0].documentRevision,4);
  assert.equal(events[0].rootModuleName,"second");
  assert.equal(events[0].documentId,"doc");
  assert.equal(h.calls[0].options.signal.aborted,false);
  pending[1].reject(new Error("late error"));
  assert.equal((await other).status,"cancelled");
  const error = new Error("network");
  pending[0].reject(error);
  assert.equal((await first).status,"failed");
  assert.equal(h.logs.length,1);
  assert.equal(h.logs[0].error,error);
  assert.equal(activity.snapshot().background,null);
  assert.equal(foreground.isCurrent(),true);
  foreground.finish();
  h.source.dispose();
});

test("Provider hierarchy begins with immutable roots, fetches only expanded occurrences and preserves source DTOs",async()=>{
  const before=JSON.stringify({info,modules}),h=harness();
  assert.equal(h.source.kind,"provider-hierarchy");assert.equal(h.calls.length,0);
  const roots=h.source.read();assert.equal(roots.length,2);assert.equal(roots[0].children.length,0);
  assert.equal(roots[0].providerChildren.canLoad,true);assert.ok(Object.isFrozen(roots)&&Object.isFrozen(roots[0]));
  assert.equal((await h.source.loadChildren("top",[])).status,"committed");
  assert.equal(h.calls.length,1);assert.deepEqual(h.calls[0].params,{designId:"chip",revision:4,rootModuleName:"top",parentOccurrencePath:[],depth:1,limit:100,cursor:null});
  assert.deepEqual(h.source.read()[0].children[0].canonicalOccurrencePath,["u/slash[0]"]);
  assert.equal((await h.source.loadChildren("top",[])).status,"cached");assert.equal(h.calls.length,1);
  assert.equal((await h.source.loadChildren("top",["u/slash[0]"])).status,"cached","known leaves do not issue empty queries");
  assert.equal(JSON.stringify({info,modules}),before);assert.deepEqual(h.logs,[]);h.source.dispose();
});

test("Provider hierarchy pagination keeps root/path/revision identities separate and appends only the requested page",async()=>{
  const h=harness(params=>Promise.resolve(result(params.rootModuleName,params.parentOccurrencePath,
    [row(params.cursor===null?"u0":"u1")],params.cursor===null?"next":null)));
  await h.source.loadChildren("top",[]);assert.equal(h.source.read()[0].providerChildren.hasMore,true);
  await h.source.loadChildren("top",[],{more:true});
  assert.deepEqual(h.source.read()[0].children.map(node=>node.instanceName),["u0","u1"]);
  assert.equal(h.calls[1].params.cursor,"next");assert.equal(h.source.read()[0].providerChildren.hasMore,false);
  await h.source.loadChildren("second",[]);assert.equal(h.calls[2].params.rootModuleName,"second");
  assert.notEqual(h.source.read()[0].children[0].id,h.source.read()[1].children[0].id);h.source.dispose();
});

test("Provider hierarchy coalesces duplicate expansions and cancels late results without changing the old tree",async()=>{
  for(const stop of [h=>h.controller.abort(),h=>h.source.dispose(),h=>{h.active=false;}]){
    let release;const controller=new AbortController();let h;
    h={...harness(()=>new Promise(resolve=>{release=resolve;}),{isCurrent:()=>h.active}),controller,active:true};
    const first=h.source.loadChildren("top",[],{signal:controller.signal}),second=h.source.loadChildren("top",[]);
    assert.equal(first,second);assert.equal(h.calls.length,1);assert.equal(h.source.read()[0].providerChildren.loading,true);
    stop(h);release(result("top"));assert.equal((await first).status,"cancelled");
    assert.equal(h.source.read()[0].children.length,0);assert.equal(h.source.read()[0].providerChildren.loading,false);
    assert.deepEqual(h.logs,[]);h.source.dispose();
  }
});

test("Provider hierarchy failures retain cached children and original errors with bounded exportable scope",async()=>{
  const original=new Error("provider offline",{cause:new Error("socket original cause")});let broken=false;
  const h=harness(params=>broken?Promise.reject(original):Promise.resolve(result(params.rootModuleName,[],[row("u0")],"next")));
  await h.source.loadChildren("top",[]);broken=true;
  assert.equal((await h.source.loadChildren("top",[],{more:true})).status,"failed");
  assert.deepEqual(h.source.read()[0].children.map(node=>node.instanceName),["u0"]);
  assert.equal(h.source.read()[0].providerChildren.failed,true);assert.equal(h.logs.length,1);assert.equal(h.logs[0].error,original);
  assert.equal(h.logs[0].details.operation,"provider.hierarchy");assert.equal(h.logs[0].details.documentRevision,4);
  assert.equal(h.logs[0].details.rootModuleName,"top");assert.equal(h.logs[0].details.retainedPreviousTree,true);
  const log=createProcessLog();log.append({level:"error",phase:"navigation",message:original.message,details:{...h.logs[0].details,error:original}});
  assert.match(log.toJsonLines(),/socket original cause/);assert.doesNotMatch(log.toJsonLines(),/providerGraphOverrides|connections/);
  h.source.dispose();
  const sink=createProviderHierarchy({info,modules,client:{request(){throw original;}},reportFailure(){throw Error("sink");}});
  assert.equal((await sink.loadChildren("top",[])).error,original);sink.dispose();
});

test("Provider hierarchy rejects wrong root/revision/path, repeated pages and non-progressing cursors transactionally",async()=>{
  for(const damage of [value=>({...value,rootModuleName:"second"}),value=>({...value,sourceRevision:5}),
    value=>({...value,nodes:[row("other",["wrong"])]}),value=>({...value,nextCursor:"next",truncated:true}),
    value=>({...value,nodes:[],nextCursor:"another",truncated:true}),value=>({...value,nodes:[row("u0")]})]){
    let broken=false;
    const h=harness(params=>Promise.resolve(broken?damage(result("top",[],[row("u1")],null)):result("top",[],[row("u0")],"next")));
    await h.source.loadChildren("top",[]);broken=true;
    assert.equal((await h.source.loadChildren("top",[],{more:true})).status,"failed");
    assert.deepEqual(h.source.read()[0].children.map(node=>node.instanceName),["u0"]);
    assert.equal(h.logs[0].error.code,"provider.invalid-dto");h.source.dispose();
  }
});

test("directory seed is revision scoped, reports a partial root once and rejects cyclic cursors without losing retry", async () => {
  const seed = result("top", [], [row("u0")], "a");
  assert.throws(() => harness(null, { skeleton: { ...seed, sourceRevision: 2 } }), { code: "provider.invalid-dto" });
  const partial = harness(null, { skeleton: { ...seed, nextCursor: null } });
  await partial.source.loadChildren("top", []);
  assert.equal(partial.source.read().truncated, true);
  assert.equal(partial.logs.length, 1);
  assert.equal(partial.logs[0].details.code, "provider.hierarchy-source-truncated");
  assert.equal(partial.logs[0].details.level, "warning");
  partial.source.dispose();
  let repaired = false;
  const h = harness(({ cursor }) => cursor === "a" ? result("top", [], [row("u1")], "b") :
    result("top", [], [row("u2")], repaired ? null : "a"), { skeleton: seed });
  const more = () => h.source.loadChildren("top", [], { more: true });
  assert.equal((await more()).status, "committed");
  assert.equal((await more()).status, "failed");
  assert.equal(h.source.read()[0].children.length, 2);
  assert.equal(h.logs[0].details.code, "provider.invalid-dto");
  repaired = true;
  assert.equal((await more()).status, "committed");
  assert.deepEqual(h.calls.map(row => row.params.cursor), ["a", "b", "b"]);
  assert.equal(h.source.read()[0].children.length, 3);
  h.source.dispose();
});

test("a failed activity start releases the page and the request retains its original occurrence while waiting", async () => {
  let first = true;
  const original = new Error("activity unavailable");
  const h = harness(null, { activity: { begin() { if (first) throw original; } } });
  const failed = await h.source.loadChildren("top", []);
  assert.equal(failed.error, original);
  assert.equal(h.logs[0].error, original);
  assert.equal(h.logs[0].details.operation, "provider.hierarchy");
  assert.equal(h.source.read()[0].providerChildren.loading, false);
  first = false;
  const path = [], request = h.source.loadChildren("top", path);
  path.push("another");
  assert.equal((await request).status, "committed");
  assert.equal(h.logs.length, 1);
  assert.equal(h.calls.length, 1);
  h.source.dispose();
});

test("Provider hierarchy stays within 2000 nodes, stops requests at the cap and reports a partial result once",async()=>{
  let serial=0,page=0;
  const h=harness(params=>Promise.resolve(result("top",[],Array.from({length:params.limit},()=>row("u"+serial++)),String(++page))));
  for(let index=0;index<20;index++)await h.source.loadChildren("top",[],{more:index!==0});
  assert.equal(h.source.read()[0].children.length+2,PROVIDER_HIERARCHY_POLICY.maximumNodes);
  assert.equal(h.calls.at(-1).params.limit,98);const calls=h.calls.length;
  assert.equal((await h.source.loadChildren("top",[],{more:true})).status,"partial");
  assert.equal(h.calls.length,calls);assert.equal(h.source.read().truncated,true);
  assert.equal(h.source.read()[0].providerChildren.hasMore,false);assert.equal(h.logs[0].details.level,"warning");
  await h.source.loadChildren("top",[],{more:true});assert.equal(h.logs.length,1);h.source.dispose();
});

test("Provider hierarchy respects the 64-segment boundary and cycle markers without probing children",async()=>{
  const h=harness(params=>Promise.resolve(result("top",params.parentOccurrencePath,[row("u",params.parentOccurrencePath,1)])));
  let path=[];
  for(let depth=0;depth<64;depth++){await h.source.loadChildren("top",path);path=[...path,"u"];}
  const calls=h.calls.length;assert.equal((await h.source.loadChildren("top",path)).status,"cached");assert.equal(h.calls.length,calls);
  assert.equal(h.source.read().truncated,true);assert.equal(h.logs[0].details.code,"provider.hierarchy-depth-budget");h.source.dispose();
  const cyclic=harness(()=>Promise.resolve(result("top",[],[{...row("u",[],1),isCycle:true}])));
  await cyclic.source.loadChildren("top",[]);assert.equal((await cyclic.source.loadChildren("top",["u"])).status,"cached");assert.equal(cyclic.calls.length,1);cyclic.source.dispose();
});

test("scope-query exceptions stay inside the hierarchy boundary and cannot mask the original failure",async()=>{
  const original=new Error("scope query failed");let broken=false;
  const h=harness(()=>{broken=true;return Promise.resolve(result("top"));},{isCurrent:()=>{if(broken)throw original;return true;}});
  const response=await h.source.loadChildren("top",[]);assert.equal(response.status,"failed");assert.equal(h.logs[0].error,original);h.source.dispose();
});

test("Provider-supplied partial hierarchy is visible and logs one bounded warning without repeated cached diagnostics",async()=>{
  const context={documentId:"snapshot:custom:4",sessionId:"single:primary",page:"p1",ignored:{sensitive:"not context"}};
  const h=harness(()=>Promise.resolve({...result("top"),truncated:true,nextCursor:null}),{context});
  await h.source.loadChildren("top",[]);assert.equal(h.source.read()[0].truncated,true);
  assert.equal(h.logs.length,1);assert.equal(h.logs[0].details.code,"provider.hierarchy-source-truncated");
  assert.equal(h.logs[0].details.level,"warning");assert.equal(h.logs[0].details.documentId,"snapshot:custom:4");
  assert.equal(h.calls[0].options.context.documentId,"snapshot:custom:4");assert.equal(h.logs[0].details.ignored,undefined);
  await h.source.loadChildren("top",[]);assert.equal(h.logs.length,1);h.source.dispose();
});
