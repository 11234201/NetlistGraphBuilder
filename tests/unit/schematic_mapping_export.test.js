import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { withSchematicExportHighlights } from "../../src/ui/schematic_export_highlights.js";
import { registerViewportHost } from "../../src/ui/viewport_host.js";
import { createSvgScene, svgElement, renderSvgScene } from "../../src/render/svg_scene_renderer.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";
import { CELL_MAPPING_CHANGES } from "../../src/contracts/provider_snapshot.js";
import { createGoldenController } from "../../src/app/golden_controller.js";
import { createProcessLog } from "../../src/app/processLog.js";

const kinds=CELL_MAPPING_CHANGES;
function fixture(){
  const nodes=Array.from({length:6},(_,index)=>svgElement("g",{class:"node","data-node-id":`cell:u${index}`},[
    svgElement("rect",{class:"node-shape",x:index*30,y:0,width:20,height:20})]));
  const edges=[svgElement("g",{class:"edge","data-edge-id":"e0","data-net":"bus"},[
    svgElement("path",{class:"wire",d:"M 0 0 L 10 0"})])];
  const scene=createSvgScene({kind:"svg-scene.v1",bounds:{width:640,height:420},ariaLabel:"Mapping Export",
    nodeCount:nodes.length,edgeCount:edges.length,readNodes:(start,end)=>nodes.slice(start,end),readEdges:(start,end)=>edges.slice(start,end)});
  return {scene,nodes,edges};
}
function vectorMount(entries){
  return {querySelectorAll(selector){
    const requested=selector.split(",").map(value=>value.slice(1));
    return entries.filter(row=>requested.some(name=>row.classes.includes(name))).map(row=>({
      dataset:{nodeId:row.id},classList:{contains:name=>row.classes.includes(name)}
    }));
  }};
}
const standalone=scene=>createStandaloneSvg(renderSvgScene(scene));

test("SVG and Canvas export the same five mapping roles and selection byte for byte without mutating source scene",t=>{
  const {scene,nodes,edges}=fixture(),before=JSON.stringify({nodes,edges}),mapping=new Map(kinds.map((kind,index)=>[`cell:u${index}`,kind]));
  const svg=vectorMount(kinds.map((kind,index)=>({id:`cell:u${index}`,classes:[...(index===1?["is-selected"]:[]),"is-mapping-"+kind]})));
  const canvas={},release=registerViewportHost(canvas,{backend:"canvas",getSelection:()=>({nodeIds:["cell:u1"]}),getMappingHighlights:()=>new Map(mapping)});t.after(release);
  const first=standalone(withSchematicExportHighlights(scene,svg)),second=standalone(withSchematicExportHighlights(scene,canvas));
  assert.equal(first,second);
  for(const kind of kinds)assert.match(first,new RegExp(`class="node (?:is-selected )?is-mapping-${kind}"`));
  assert.equal(JSON.stringify({nodes,edges}),before);assert.equal(scene.readNodes(5,6)[0],nodes[5]);
  assert.equal(withSchematicExportHighlights(scene,canvas).readNodes(5,6)[0],nodes[5],"Untouched primitives retain their identity");
});

test("standalone mapping colours and dash patterns exactly match the product stylesheet",()=>{
  const css=readFileSync(new URL("../../styles.css",import.meta.url),"utf8"),exported=standalone(fixture().scene);
  for(const kind of kinds){const rule=new RegExp(`\\.node\\.is-mapping-${kind} \\.node-shape \\{[^}]*\\}`),match=css.match(rule);
    assert.ok(match,kind);assert.ok(exported.includes(match[0]),"Standalone SVG embeds the complete product rule for "+kind);}
});

test("two-net SVG and Canvas exports preserve only the selected net alongside all mapping classes byte for byte",t=>{
  const {scene}=fixture(),edges=["chosen","unselected"].map((net,index)=>svgElement("g",{
    class:"edge","data-edge-id":"e"+index,"data-net":net
  },[svgElement("path",{class:"wire",d:`M 0 ${index} L 10 ${index}`})]));
  const twoNets=createSvgScene({...scene,edgeCount:2,readEdges:(start,end)=>edges.slice(start,end)});
  const mapping=new Map(kinds.map((kind,index)=>[`cell:u${index}`,kind]));
  const nodeMount=vectorMount(kinds.map((kind,index)=>({id:`cell:u${index}`,classes:["is-mapping-"+kind]})));
  const selected={dataset:{net:"chosen",edgeId:"e0"},classList:{contains:kind=>kind==="is-selected"}};
  const other={dataset:{net:"unselected",edgeId:"e1"},classList:{contains:()=>false}};
  const svg={querySelectorAll:selector=>selector.startsWith(".edge[data-net]")?[selected,other]:[...nodeMount.querySelectorAll(selector),selected]};
  const canvas={},release=registerViewportHost(canvas,{backend:"canvas",getSelection:()=>({netName:"chosen"}),getMappingHighlights:()=>new Map(mapping)});t.after(release);
  const vector=withSchematicExportHighlights(twoNets,svg),raster=withSchematicExportHighlights(twoNets,canvas);
  assert.equal(standalone(vector),standalone(raster));
  assert.deepEqual(raster.readEdges(0,2).map(edge=>edge.attributes.class),["edge is-selected","edge"]);
  assert.deepEqual(twoNets.readEdges(0,2).map(edge=>edge.attributes.class),["edge","edge"]);
});

test("Compare side exports preserve overlapping selection, counterpart, diff and mapping on individual segments", t => {
  const { scene } = fixture();
  const segments = [
    { net: "bus", edgeId: "e0", sharedEdgeIds: '["e1","e2"]' },
    { net: "bus", edgeId: "e3" },
    { net: "extra", edgeId: "e4" }
  ];
  const edges = segments.map(({ net, edgeId, sharedEdgeIds }) => svgElement("g", {
    class: "edge", "data-net": net, "data-edge-id": edgeId,
    ...(sharedEdgeIds && { "data-shared-edge-ids": sharedEdgeIds })
  }));
  const graph = createSvgScene({ ...scene, edgeCount: edges.length, readEdges: (start, end) => edges.slice(start, end) });
  const nodes = vectorMount([
    { id: "cell:u0", classes: ["is-mapping-rewired", "is-compare-match", "is-compare-counterpart", "is-selected"] },
    { id: "cell:u1", classes: ["is-compare-unmatched", "is-mapping-added"] }
  ]);
  const expected = ["is-selected is-compare-counterpart is-compare-match", "is-compare-match",
    "is-compare-counterpart is-compare-unmatched"];
  const wires = segments.map((dataset, index) => ({ dataset,
    classList: { contains: name => expected[index].split(" ").includes(name) } }));
  const svg = { querySelectorAll: selector => selector.startsWith(".edge[data-net]") ? wires
    : [...nodes.querySelectorAll(selector), ...wires] };
  const selection = { nodeIds: ["cell:u0"], edgeIds: ["e1"] };
  const counterpart = { nodeIds: ["cell:u0"], edgeIds: ["e2"], netName: "extra" };
  const canvas = {};
  const release = registerViewportHost(canvas, { backend: "canvas",
    getSelection: () => selection, getCounterpart: () => counterpart,
    getCompareHighlights: () => ({ matchesNode: id => id === "cell:u0", isUnmatchedNode: id => id === "cell:u1",
      matchesNet: name => name === "bus" }),
    getMappingHighlights: () => new Map([["cell:u0", "rewired"], ["cell:u1", "added"]])
  });
  t.after(release);
  const exported = withSchematicExportHighlights(graph, canvas);
  selection.edgeIds.length = counterpart.nodeIds.length = 0;
  counterpart.netName = "bus";
  assert.equal(standalone(exported), standalone(withSchematicExportHighlights(graph, svg)));
  assert.deepEqual(exported.readEdges(0, 3).map(edge => edge.attributes.class), expected.map(value => "edge " + value));
  assert.equal(exported.readNodes(2, 3)[0], graph.readNodes(2, 3)[0]);
  assert.ok(edges.every(edge => edge.attributes.class === "edge"));
});

test("invalid mapping kinds cannot become exported classes and ordinary exports keep original scene identity",t=>{
  const {scene}=fixture(),canvas={},mapping=new Map([["cell:u0","constructor"],["cell:u1",'added\" onload=\"evil'],[12,"added"]]);
  const release=registerViewportHost(canvas,{backend:"canvas",getSelection:()=>null,getMappingHighlights:()=>mapping});t.after(release);
  assert.equal(withSchematicExportHighlights(scene,canvas),scene);
  assert.equal(withSchematicExportHighlights(scene,vectorMount([])),scene);
  assert.equal(withSchematicExportHighlights(scene,vectorMount([{id:"cell:u0",classes:["is-mapping-constructor"]}])),scene);
  const empty={},stop=registerViewportHost(empty,{backend:"canvas",getSelection:()=>({nodeIds:[],edgeIds:[],netName:null})});t.after(stop);
  assert.equal(withSchematicExportHighlights(scene,empty),scene);
});

test("a committed mapping export snapshots the caller map and preserves existing selection-only exports",t=>{
  const {scene}=fixture(),canvas={},mapping=new Map([["cell:u0","added"]]);
  const release=registerViewportHost(canvas,{backend:"canvas",getSelection:()=>({nodeIds:["cell:u0"]}),getMappingHighlights:()=>mapping});t.after(release);
  const exported=withSchematicExportHighlights(scene,canvas);mapping.set("cell:u0","removed");
  assert.equal(exported.readNodes(0,1)[0].attributes.class,"node is-selected is-mapping-added");
  const selectionOnly={},stop=registerViewportHost(selectionOnly,{backend:"canvas",getSelection:()=>({nodeIds:["cell:u0"],edgeIds:["e0"]})});t.after(stop);
  const selected=withSchematicExportHighlights(scene,selectionOnly);
  assert.equal(selected.readNodes(0,1)[0].attributes.class,"node is-selected");
  assert.equal(selected.readEdges(0,1)[0].attributes.class,"edge is-selected");
});

test("export decoration preserves a lazy scene reader's original exception and cause",t=>{
  const {scene}=fixture(),error=new Error("Original scene read failed",{cause:new Error("Original export cause")}),canvas={};
  const release=registerViewportHost(canvas,{backend:"canvas",getSelection:()=>null,getMappingHighlights:()=>new Map([["cell:u0","rewired"]])});t.after(release);
  const failing={...scene,readNodes(){throw error;}},exported=withSchematicExportHighlights(failing,canvas);
  assert.throws(()=>renderSvgScene(exported),value=>value===error&&value.cause.message==="Original export cause");
});

test("mapping export reader failure is logged once by the existing SVG export owner with its original cause",t=>{
  const {scene}=fixture(),error=new Error("Mapping scene reader failed",{cause:new Error("Mapping reader original cause")}),canvas={},log=createProcessLog(),failures=[],statuses=[];
  const release=registerViewportHost(canvas,{backend:"canvas",getSelection:()=>null,getMappingHighlights:()=>new Map([["cell:u0","restructured"]])});t.after(release);
  const state={compare:{active:false},graph:{nodes:[{id:"cell:u0"}],edges:[]},currentModule:{name:"source_top"},singleWorkspaceIdentity:"ready",
    scene:{...scene,readNodes(){throw error;}},viewMode:"whole",document:{documentId:"snapshot-left",sourceRevision:1}};
  const controller=createGoldenController({state,elements:{},exportScene:value=>withSchematicExportHighlights(value,canvas),services:{
    browserDownload:{text(){assert.fail("A failed export cannot download a success");}},setStatus:value=>statuses.push(value),
    logProcess(level,phase,message,details){failures.push(details);log.append({level,phase,message,details});}}});
  controller.exportCurrentSvg();assert.equal(failures.length,1);assert.equal(failures[0].error,error);
  assert.equal(failures[0].operation,"export-svg");assert.equal(failures[0].moduleName,"source_top");
  assert.match(log.toJsonLines(),/Mapping reader original cause/);assert.match(statuses[0],/export failed/);
});

test("a Compare snapshot failure reports only the requested side and retains the original error if logging throws", t => {
  const { scene } = fixture(), error = new Error("Compare diff read failed", { cause: new Error("Snapshot cause") });
  const canvas = {}, failures = [], statuses = [];
  t.after(registerViewportHost(canvas, { backend: "canvas", getSelection: () => null,
    getCompareHighlights() { throw error; } }));
  const graph = { moduleName: "peer", nodes: [{ id:"cell:u0" }], edges: [], view: { mode: "focused" }, layoutProvider: "test-provider" };
  const controller = createGoldenController({ elements: {},
    state: { compare: { active: true, workspaceIdentity: "ready", graphs: { right: graph }, scenes: { right: scene } } },
    readCompareSource: side => ({ document: { documentId: "source-" + side, sourceRevision: 7 } }),
    exportScene: value => withSchematicExportHighlights(value, canvas),
    services: {
      browserDownload: { text() { assert.fail("A failed export must not download"); } },
      setStatus: value => statuses.push(value),
      logProcess(level, phase, message, details) { failures.push({ level, phase, details }); throw new Error("Log sink"); }
    }
  });
  controller.exportCurrentSvg("right");
  assert.deepEqual(failures, [{ level: "error", phase: "export", details: {
    error, operation: "export-svg", code: "svg.export-failed", fileName: "peer-right-focused.svg",
    documentId: "source-right", documentRevision: 7, sessionId: "compare:right", moduleName: "peer",
    view: "focused", side: "right", provider: "test-provider", recovery: "retained-previous-view"
  } }]);
  assert.equal(failures[0].details.error, error);
  assert.deepEqual(statuses, ["SVG export failed: Compare diff read failed"]);
});
