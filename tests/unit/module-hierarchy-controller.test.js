import assert from "node:assert/strict";
import test from "node:test";
import { createModuleHierarchyController } from "../../src/ui/module_hierarchy_controller.js";
import { buildModuleHierarchy } from "../../src/domains/netlist/module_hierarchy.js";
import { createProviderHierarchy } from "../../src/application/provider_hierarchy.js";
import { renderModuleHierarchyPanel, readHierarchyIdentity } from "../../src/ui/module_hierarchy_panel.js";

function localIdentity(path) {
  return { moduleHierarchyLocal: "", moduleHierarchyPathJson: JSON.stringify(path), moduleHierarchyRootJson: '"top"' };
}

test("local occurrences distinguish one escaped slash segment from two nested segments", () => {
  const design = { modules: [
    { name: "top", cells: [{ instance: "u/0", type: "leaf" }, { instance: "u", type: "mid" }] },
    { name: "mid", cells: [{ instance: "0", type: "leaf" }] }, { name: "leaf", cells: [] }
  ] };
  const navigated = [], errors = [], container = { innerHTML: "", addEventListener() {} };
  let context = { rootModuleName: "top", occurrencePath: ["u/0"] };
  const controller = createModuleHierarchyController({
    container, getHierarchy: () => buildModuleHierarchy(design), getCurrentModuleName: () => "leaf",
    getCurrentOccurrenceContext: () => context, navigate: (name, next) => { context = next; navigated.push([name, next]); },
    reportFailure(error, details) { errors.push({ error, details }); }
  });
  const click = identity => controller.handleClick({ target: { closest: () => ({ dataset: {
    moduleHierarchyName: "leaf", moduleHierarchyPath: "u/0", ...identity
  } }) } });
  controller.render();
  assert.match(container.innerHTML, /data-module-hierarchy-path-json="\[&quot;u\/0&quot;\]"[^>]*aria-current="page"/);
  assert.match(container.innerHTML, /data-module-hierarchy-path-json="\[&quot;u&quot;,&quot;0&quot;\]"/);
  assert.equal(click(localIdentity(["u/0"])), false);
  assert.equal(click(localIdentity(["u", "0"])), true);
  assert.equal(click(localIdentity(["u/0"])), true);
  assert.deepEqual(navigated.map(([, next]) => next.occurrencePath), [["u", "0"], ["u/0"]]);
  assert.equal(click({ ...localIdentity([]), moduleHierarchyPathJson: "broken" }), false);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].details.operation, "navigation.hierarchy");
  assert.equal(errors[0].details.code, "hierarchy.invalid-identity");
  assert.equal(errors[0].details.targetModuleName, "leaf");
  assert.equal(errors[0].details.retainedPreviousView, true);
  assert.ok(errors[0].error instanceof SyntaxError);
  assert.equal(navigated.length, 2);
});

test("module hierarchy controller renders and navigates through restricted ports", () => {
  let clickHandler;
  let removedHandler;
  const container = {
    innerHTML: "",
    addEventListener(type, handler) { if (type === "click") clickHandler = handler; },
    removeEventListener(type, handler) { if (type === "click") removedHandler = handler; }
  };
  const design = {
    modules: [
      { name: "child", displayName: "child", cells: [] },
      { name: "top", displayName: "top", cells: [{ instance: "u0", type: "child" }] }
    ]
  };
  const navigated = [];
  const controller = createModuleHierarchyController({
    container,
    getHierarchy: () => buildModuleHierarchy(design),
    getCurrentModuleName: () => "top",
    navigate: (name) => navigated.push(name)
  });
  controller.render();
  assert.match(container.innerHTML, /top/);
  assert.match(container.innerHTML, /child/);
  assert.equal(clickHandler({ target: { closest: () => ({ dataset: { moduleHierarchyName: "top" } }) } }), false);
  assert.equal(clickHandler({ target: { closest: () => ({ dataset: { moduleHierarchyName: "child" } }) } }), true);
  assert.deepEqual(navigated, ["child"]);
  controller.dispose();
  assert.equal(removedHandler, clickHandler);
});

test("module hierarchy controller clears when no design is open", () => {
  const container = { innerHTML: "stale", addEventListener() {} };
  const controller = createModuleHierarchyController({
    container,
    getHierarchy: () => null,
    getCurrentModuleName: () => null,
    navigate() {}
  });
  controller.render();
  assert.equal(container.innerHTML, "");
});

test("closed module hierarchy defers expansion until the panel opens", () => {
  let toggleHandler;
  let queries = 0;
  const panel = {
    open: false,
    addEventListener(type, handler) { if (type === "toggle") toggleHandler = handler; }
  };
  const container = { innerHTML: "", addEventListener() {} };
  const controller = createModuleHierarchyController({
    container,
    panel,
    getHierarchy: () => (queries += 1, []),
    getCurrentModuleName: () => null,
    navigate() {}
  });
  assert.equal(controller.render(), false);
  assert.equal(queries, 0);
  panel.open = true;
  toggleHandler();
  assert.equal(queries, 1);
});

test("open module hierarchy filters a cached tree and preserves sibling navigation", () => {
  let clickHandler;
  let inputHandler;
  let removedInputHandler;
  let queries = 0;
  const panel = {
    open: true,
    addEventListener() {},
    removeEventListener() {}
  };
  const container = {
    innerHTML: "",
    addEventListener(type, handler) { if (type === "click") clickHandler = handler; },
    removeEventListener() {}
  };
  const filterInput = {
    value: "",
    addEventListener(type, handler) { if (type === "input") inputHandler = handler; },
    removeEventListener(type, handler) { if (type === "input") removedInputHandler = handler; }
  };
  const design = {
    modules: [
      { name: "child", displayName: "child", cells: [] },
      { name: "top", displayName: "top", cells: [
        { instance: "u0", instanceDisplayName: "u0", type: "child" },
        { instance: "u1", instanceDisplayName: "u1", type: "child" }
      ] }
    ]
  };
  const navigated = [];
  const controller = createModuleHierarchyController({
    container,
    panel,
    filterInput,
    getHierarchy: () => (queries += 1, buildModuleHierarchy(design)),
    getCurrentModuleName: () => "top",
    navigate: (name) => navigated.push(name)
  });

  controller.render();
  assert.equal(queries, 1);
  filterInput.value = "u1";
  assert.equal(inputHandler(), true);
  assert.equal(queries, 1);
  assert.match(container.innerHTML, /u1 : child/);
  assert.doesNotMatch(container.innerHTML, /u0 : child/);
  assert.equal(clickHandler({ target: { closest: () => ({ dataset: { moduleHierarchyName: "child" } }) } }), true);
  assert.equal(panel.open, true);
  assert.equal(filterInput.value, "u1");
  assert.deepEqual(navigated, ["child"]);

  controller.dispose();
  assert.equal(removedInputHandler, inputHandler);
});

test("module hierarchy navigation forwards canonical occurrence context", () => {
  let clickHandler;
  const container = {
    innerHTML: "",
    addEventListener(type, handler) { if (type === "click") clickHandler = handler; },
    removeEventListener() {}
  };
  const navigated = [];
  const controller = createModuleHierarchyController({
    container,
    getHierarchy: () => [],
    getCurrentModuleName: () => "top",
    navigate: (...args) => navigated.push(args)
  });
  assert.equal(clickHandler({ target: {
    closest: () => ({ dataset: {
      moduleHierarchyName: "child",
      ...localIdentity(["u_child", "u_leaf"])
    } })
  } }), true);
  assert.deepEqual(navigated, [["child", {
    occurrencePath: ["u_child", "u_leaf"],
    rootModuleName: "top"
  }]]);
  controller.dispose();
});

test("module hierarchy root navigation preserves an explicit empty occurrence path", () => {
  let clickHandler;
  const container = {
    innerHTML: "",
    addEventListener(type, handler) { if (type === "click") clickHandler = handler; },
    removeEventListener() {}
  };
  const navigated = [];
  const controller = createModuleHierarchyController({
    container,
    getHierarchy: () => [],
    getCurrentModuleName: () => "child",
    getCurrentOccurrenceContext: () => ({ rootModuleName: "top", occurrencePath: ["u_child"] }),
    navigate: (...args) => navigated.push(args)
  });
  assert.equal(clickHandler({ target: {
    closest: () => ({ dataset: {
      moduleHierarchyName: "top",
      moduleHierarchyId: "top",
      ...localIdentity([])
    } })
  } }), true);
  assert.deepEqual(navigated, [["top", { occurrencePath: [], rootModuleName: "top" }]]);
  controller.dispose();
});

test("module hierarchy root click is a no-op when that root is already current", () => {
  let clickHandler;
  const container = {
    innerHTML: "",
    addEventListener(type, handler) { if (type === "click") clickHandler = handler; },
    removeEventListener() {}
  };
  const navigated = [];
  const controller = createModuleHierarchyController({
    container,
    getHierarchy: () => [],
    getCurrentModuleName: () => "top",
    getCurrentOccurrenceContext: () => null,
    navigate: (...args) => navigated.push(args)
  });
  assert.equal(clickHandler({ target: {
    closest: () => ({ dataset: {
      moduleHierarchyName: "top",
      moduleHierarchyId: "top",
      ...localIdentity([])
    } })
  } }), false);
  assert.deepEqual(navigated, []);
  controller.dispose();
});

test("module hierarchy can choose another occurrence of the current module", () => {
  let clickHandler;
  const container = {
    innerHTML: "",
    addEventListener(type, handler) { if (type === "click") clickHandler = handler; },
    removeEventListener() {}
  };
  const navigated = [];
  const controller = createModuleHierarchyController({
    container,
    getHierarchy: () => [],
    getCurrentModuleName: () => "child",
    getCurrentOccurrenceContext: () => ({ rootModuleName: "top", occurrencePath: ["u0"] }),
    navigate: (...args) => navigated.push(args)
  });
  assert.equal(clickHandler({ target: {
    closest: () => ({ dataset: {
      moduleHierarchyName: "child",
      ...localIdentity(["u1"])
    } })
  } }), true);
  assert.deepEqual(navigated, [["child", {
    occurrencePath: ["u1"],
    rootModuleName: "top"
  }]]);
  controller.dispose();
});

function lazyController(query) {
  const info={designId:"chip",sourceRevision:1,topModules:["top"],moduleCount:2},calls=[],logs=[],navigated=[];
  let release,toggle,filter,current;
  const create=(label="Top")=>createProviderHierarchy({info,modules:[{name:"top",displayName:label,cells:[{isHinst:true,type:"child"}]},{name:"child",cells:[]}],
    client:{request(method,params,options){calls.push({method,params,options});return query?query(params,options):new Promise(resolve=>{release=resolve;});}},
    reportFailure:(error,details)=>logs.push({error,details})});
  current=create();const original=current;
  const panel={open:true,addEventListener(type,fn){if(type==="toggle")toggle=fn;},removeEventListener(){}};
  const input={value:"",addEventListener(type,fn){if(type==="input")filter=fn;},removeEventListener(){}};
  const container={innerHTML:"",addEventListener(){},removeEventListener(){}};
  const controller=createModuleHierarchyController({container,panel,filterInput:input,getHierarchy:()=>current,getCurrentModuleName:()=>"top",
    navigate:(...args)=>navigated.push(args),reportFailure:(error,details)=>logs.push({error,details})});
  const event=(action="expand",path=[])=>({target:{closest(selector){return selector==="[data-provider-hierarchy-action]"?{dataset:{providerHierarchyAction:action,
    providerHierarchyRootJson:JSON.stringify("top"),providerHierarchyPathJson:JSON.stringify(path)}}:null;}}});
  const result={designId:"chip",sourceRevision:1,rootModuleName:"top",nodes:[{canonicalId:"u/slash[0]",displayName:"u/slash[0]",escaped:true,moduleName:"child",
    canonicalPath:["u/slash[0]"],childCount:0,leafCount:1,isCycle:false,parameterBinding:[]}],truncated:false,nextCursor:null};
  return {controller,container,panel,input,calls,logs,navigated,event,result,source:original,
    release:()=>release(result),toggle:()=>toggle(),filter:()=>filter(),replace(){current=create("Replacement");return current;},
    legacy(){current=[];},dispose(){controller.dispose();original.dispose();current.dispose?.();}};
}
const nextTurn=()=>new Promise(resolve=>setImmediate(resolve));

test("local hierarchy rejects a stale row and ignores a late navigation error after document replacement", async () => {
  const logs = [], navigations = [];
  let revision = 1;
  const controller = createModuleHierarchyController({
    container: { innerHTML: "", addEventListener() {} },
    getHierarchy: () => [], getRevision: () => revision,
    navigate: name => { navigations.push(name); return Promise.reject(new Error("stale")); },
    reportFailure: error => logs.push(error)
  });
  const row = { dataset: { moduleHierarchyName: "leaf", ...localIdentity(["u1"]) } };
  const event = { target: { closest: selector => selector === "[data-module-hierarchy-name]" ? row : null } };
  controller.render();
  assert.equal(controller.handleClick(event), true);
  revision++;
  await nextTurn();
  assert.deepEqual(logs, []);
  assert.equal(controller.handleClick(event), false);
  assert.deepEqual(navigations, ["leaf"]);
  controller.dispose();
});

test("hierarchy search and filter failures retain the original errors even with a broken log sink", () => {
  const logs = [], focus = new Error("search focus"), render = new Error("filter");
  const container = { innerHTML: "", addEventListener() {} };
  const searchInput = { value: "previous", focus() { throw focus; } };
  const filterInput = { value: "unlisted", addEventListener() {} };
  const controller = createModuleHierarchyController({
    container, searchInput, filterInput, getHierarchy: () => [], navigate() {},
    reportFailure(error, details) { logs.push({error, details}); throw new Error("sink"); }
  });
  controller.render();
  controller.handleClick({target:{closest: () => ({hasAttribute: () => true})}});
  assert.equal(searchInput.value, "previous");
  Object.defineProperty(container, "innerHTML", { set() { throw render; } });
  assert.equal(controller.handleFilter(), false);
  assert.deepEqual(logs.map(log => log.error), [focus, render]);
  assert.deepEqual(logs.map(log => log.details.code), ["hierarchy.search-failed", "hierarchy.filter-failed"]);
  assert.ok(logs.every(log => log.details.operation === "navigation.hierarchy" && log.details.retainedPreviousView));
  controller.dispose();
});

test("a zero-hit Provider filter offers global search until the directory has loaded", async () => {
  const h = lazyController();
  h.controller.render();
  h.input.value = "missing";
  h.filter();
  assert.match(h.container.innerHTML, /No matching module/);
  assert.match(h.container.innerHTML, /Only loaded instances/);
  assert.match(h.container.innerHTML, /data-hierarchy-search>/);
  assert.equal(h.calls.length, 0);
  h.controller.handleClick(h.event());
  h.release();
  await nextTurn();
  assert.match(h.container.innerHTML, /No matching module/);
  assert.doesNotMatch(h.container.innerHTML, /Only loaded instances|data-hierarchy-search/);
  h.replace();
  h.controller.render();
  assert.equal(h.input.value, "");
  h.dispose();
});

test("hierarchy navigation catches synchronous and asynchronous failures in their original source", async () => {
  const failure = new Error("opening failed", { cause: new Error("layout") });
  for (const result of ["throw", "reject", "query failure", "stale", "disposed"]) {
    const logs = [], container = { innerHTML: "", addEventListener() {} };
    let source = { kind: "provider-hierarchy", read: () => [] };
    const controller = createModuleHierarchyController({ container, getHierarchy: () => {
      if (!source) throw new Error("source unavailable");
      return source;
    },
      navigate() { if (result === "throw") throw failure; return Promise.reject(failure); },
      reportFailure: (...args) => logs.push(args) });
    controller.render();
    const dataset = { moduleHierarchyName: "child", moduleHierarchyPathJson: '["x/y"]', moduleHierarchyRootJson: '"top"' };
    controller.handleClick({ target: { closest: selector => selector === "[data-module-hierarchy-name]" ? { dataset } : null } });
    if (result === "stale") source = { ...source };
    if (result === "query failure") source = null;
    if (result === "disposed") controller.dispose();
    await nextTurn();
    assert.equal(logs.length, ["stale", "disposed"].includes(result) ? 0 : 1);
    if (logs.length) {
      assert.equal(logs[0][0], failure);
      assert.equal(logs[0][1].operation, "navigation.hierarchy");
      assert.deepEqual(logs[0][1].occurrencePath, ["x/y"]);
      assert.equal(logs[0][1].targetModuleName, "child");
      if (result === "query failure") assert.equal(logs[0][1].scopeQueryError.message, "source unavailable");
    }
    controller.dispose();
  }
});

test("Provider hierarchy expands asynchronously without eager requests and filters only cached nodes",async()=>{
  const h=lazyController();h.controller.render();assert.equal(h.calls.length,0);assert.match(h.container.innerHTML,/Expand/);
  assert.equal(h.controller.handleClick(h.event()),true);assert.equal(h.calls.length,1);assert.match(h.container.innerHTML,/Loading…/);
  h.release();await nextTurn();assert.match(h.container.innerHTML,/u\/slash\[0\]/);
  assert.match(h.container.innerHTML,/data-module-hierarchy-path-json=/);assert.doesNotMatch(h.container.innerHTML,/Loading…/);
  h.input.value="slash";h.filter();assert.equal(h.calls.length,1);assert.match(h.container.innerHTML,/u\/slash/);h.dispose();
});

test("closing/replacing/disposing a Provider hierarchy panel cancels work and discards late DOM updates",async()=>{
  for(const stop of [h=>{h.panel.open=false;h.toggle();},h=>{h.replace();h.controller.render();},h=>h.controller.dispose()]){
    const h=lazyController();h.controller.render();h.controller.handleClick(h.event());stop(h);
    const html=h.container.innerHTML;assert.equal(h.calls[0].options.signal.aborted,true);
    h.release();await nextTurn();assert.equal(h.container.innerHTML,html);assert.deepEqual(h.logs,[]);h.dispose();
  }
});

test("Provider hierarchy navigates complete JSON identities even when legacy slash attributes are ambiguous",()=>{
  const h=lazyController();h.controller.render();
  const path=["u/slash[0]","other/name"];
  const dataset={moduleHierarchyName:"child",moduleHierarchyPath:"incorrect/split",moduleHierarchyRoot:"incorrect",
    moduleHierarchyPathJson:JSON.stringify(path),moduleHierarchyRootJson:JSON.stringify("top/escaped")};
  const event={target:{closest(selector){return selector==="[data-module-hierarchy-name]"?{dataset}:null;}}};
  assert.equal(h.controller.handleClick(event),true);assert.deepEqual(h.navigated,[["child",{rootModuleName:"top/escaped",occurrencePath:path}]]);
  assert.equal(h.panel.open,true);h.dispose();
});

test("Provider hierarchy refuses stale-source navigation and reports malformed identities without changing the tree",()=>{
  const h=lazyController();h.controller.render();
  const dataset={moduleHierarchyName:"child",moduleHierarchyPathJson:"not JSON",moduleHierarchyRootJson:'"top"'};
  const event={target:{closest(selector){return selector==="[data-module-hierarchy-name]"?{dataset}:null;}}};
  const html=h.container.innerHTML;assert.equal(h.controller.handleClick(event),false);assert.equal(h.container.innerHTML,html);
  assert.equal(h.logs.length,1);assert.ok(h.logs[0].error instanceof Error);assert.equal(h.logs[0].details.operation,"provider.hierarchy.ui");
  h.replace();dataset.moduleHierarchyPathJson="[]";
  assert.equal(h.controller.handleClick(event),false);assert.deepEqual(h.navigated,[]);assert.match(h.container.innerHTML,/Replacement/);
  h.legacy();h.controller.render();assert.equal(h.controller.handleClick(event),false);assert.deepEqual(h.navigated,[],"old Provider DOM identity cannot navigate a replacement file tree");h.dispose();
});

test("Provider hierarchy async mount failures keep the original exception at the UI boundary",async()=>{
  const h=lazyController(),failure=new Error("Tree mount failed");let html="",broken=false;
  Object.defineProperty(h.container,"innerHTML",{get:()=>html,set:value=>{if(broken)throw failure;html=value;}});
  h.controller.render();h.controller.handleClick(h.event());broken=true;h.release();await nextTurn();
  assert.equal(h.logs.length,1);assert.equal(h.logs[0].error,failure);assert.equal(h.logs[0].details.operation,"provider.hierarchy.ui");h.dispose();
});

test("an old Provider rejection cannot report into a source changed before the controller rerenders",async()=>{
  let reject,current;const logs=[],container={innerHTML:"",addEventListener(){},removeEventListener(){}};
  const first={kind:"provider-hierarchy",read:()=>[],loadChildren:()=>new Promise((_,no)=>{reject=no;})};current=first;
  const controller=createModuleHierarchyController({container,getHierarchy:()=>current,navigate(){},reportFailure:(...args)=>logs.push(args)});
  controller.render();controller.handleClick({target:{closest(selector){return selector==="[data-provider-hierarchy-action]"?{dataset:{providerHierarchyAction:"expand",providerHierarchyRootJson:'"top"',providerHierarchyPathJson:"[]"}}:null;}}});
  current={kind:"provider-hierarchy",read:()=>[],loadChildren(){}};const html=container.innerHTML;
  reject(new Error("old source failure"));await nextTurn();assert.deepEqual(logs,[]);assert.equal(container.innerHTML,html);controller.dispose();
});

test("Provider hierarchy renderer escapes labels and uses JSON identity data for expansion and paging",()=>{
  const source=createProviderHierarchy({info:{designId:"chip",sourceRevision:1,topModules:['top<"/'],moduleCount:1},
    modules:[],client:{request(){throw Error("not requested");}}});
  const html=renderModuleHierarchyPanel(source.read(),null);
  assert.match(html,/data-provider-hierarchy-root-json=/);assert.match(html,/&lt;/);assert.match(html,/&quot;/);assert.doesNotMatch(html,/<script/);
  const path=['u/<"/x'];assert.deepEqual(readHierarchyIdentity({providerHierarchyRootJson:JSON.stringify('top<"/'),providerHierarchyPathJson:JSON.stringify(path)},"providerHierarchy"),
    {rootModuleName:'top<"/',occurrencePath:path});source.dispose();
});
