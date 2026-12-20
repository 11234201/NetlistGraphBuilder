import assert from "node:assert/strict";
import {join} from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { verifyAigPathCommands } from "./aig_path_commands.mjs";

// Shared by host acceptance runs. The command function addresses one already
// paired page and returns the public workbench receipt.
export async function verifyRemoteNavigation({command,page,project,scratch}) {
  const verified = new Set();
  async function ok(...argv) {
    const reply = await command(...argv);
    assert.equal(reply.status,"committed",JSON.stringify({argv,reply}));
    verified.add(argv.slice(0,2).join(" "));
    return reply.result;
  }
  async function fails(code,...argv) {
    const reply = await command(...argv);
    assert.equal(reply.status,"failed",JSON.stringify({argv,reply}));
    if (code) assert.equal(reply.error.code,code,JSON.stringify({argv,reply}));
    return reply;
  }
  await ok("design","open",project + "/examples/module_hierarchy_demo.v");
  await ok("module","open","hierarchy_demo_top");
  assert.equal((await ok("view","mode","hierarchy-overview")).mode,"hierarchy-overview");
  assert.match(await page.locator("#workspaceMode").innerText(),/Hierarchy Overview/);
  await fails("INVALID_ARGUMENT","view","mode","unknown");
  await ok("history","back");
  assert.notEqual((await ok("focus","list")).mode,"hierarchy-overview");
  await ok("history","forward");
  assert.equal((await ok("focus","list")).mode,"hierarchy-overview");
  await ok("compare","enter");
  await ok("compare","module","A","hierarchy_demo_top");
  await ok("compare","module","B","compute_cluster");
  await ok("compare","apply");
  const peerBeforeOverview = await ok("focus","list","--side","B");
  assert.equal((await ok("view","mode","hierarchy-overview","--side","A")).mode,"hierarchy-overview");
  assert.deepEqual(await ok("focus","list","--side","B"),peerBeforeOverview);
  assert.deepEqual((await ok("view","mode","hierarchy-overview")).modes,
    { A:"hierarchy-overview", B:"hierarchy-overview" });
  await ok("path","add","start","input:a","--side","B");
  await ok("path","add","end","output:y","--side","B");
  assert.equal((await ok("path","apply","--side","B")).status,"complete");
  assert.deepEqual(await ok("display","renderer","auto"), { preference:"auto", backends:{ A:"svg", B:"svg" } });
  for (const side of ["left","right"]) {
    assert.equal(await page.locator("#" + side + "SchematicMount").getAttribute("data-render-backend"), "svg");
  }
  await fails("INVALID_ARGUMENT","path","apply","--side","B","--cross-hierarchy","--local");
  assert.equal((await ok("path","report","--side","B")).status,"complete");
  assert.equal((await ok("path","draft","--side","A")).enabled,false);
  assert.equal((await ok("view","mode","hierarchy-overview","--side","B")).mode,"hierarchy-overview");
  assert.equal((await ok("path","draft","--side","B")).enabled,false);
  await ok("compare","exit");
  await ok("path","add","start","input:a");
  await ok("path","add","end","output:y");
  assert.equal((await ok("path","apply","--local")).status,"complete");
  assert.equal((await ok("view","mode","hierarchy-overview")).mode,"hierarchy-overview");
  assert.equal((await ok("path","draft")).enabled,false);
  const tree = await ok("hierarchy","list","--filter","u_compute");
  const choices = await ok("hierarchy","occurrences","compute_cluster");
  assert.equal(choices.length,2);
  assert.deepEqual(tree.items.map(row => row.id).sort(),choices.map(row => row.id).sort());
  const child = choices.find(row => row.instanceName === "u_compute_right");
  assert.ok(child);
  await ok("hierarchy","open",child.id);
  const selected = await ok("selection","set","input:a");
  assert.equal(selected.selection.moduleName,"compute_cluster");
  assert.deepEqual(selected.selection.occurrencePath,["u_compute_right"]);
  const parents = await ok("inspect","connections","input:a","--group","parent");
  assert.equal(parents.items[0].target.name,"after_left");
  const occurrenceGolden = scratch && join(scratch,"right-occurrence.json");
  if (occurrenceGolden) await ok("golden","save","--out",occurrenceGolden,"--overwrite");
  const followed = await ok("inspect","follow",JSON.stringify(parents.items[0].target));
  assert.equal(followed.selection.moduleName,"hierarchy_demo_top");
  assert.equal(followed.selection.name,"after_left");
  await ok("hierarchy","enter","cell:u_compute_left");
  await ok("selection","set","input:a");
  assert.equal((await ok("inspect","connections","input:a","--group","parent")).items[0].target.name,"a");
  await fails("STALE_REFERENCE","selection","set",JSON.stringify(selected.selection));
  await fails("STALE_REFERENCE","inspect","follow",JSON.stringify(parents.items[0].target));
  if (occurrenceGolden) {
    await ok("golden","load",occurrenceGolden);
    assert.deepEqual((await ok("selection","set","input:a")).selection.occurrencePath,child.occurrencePath);
  }
  await fails("OCCURRENCE_NOT_FOUND","hierarchy","open","missing");

  const design = "module top(input a, output y); wire n; BUF u1 (.A(a), .Y(n)); INV u2 (.A(n), .Y(y)); endmodule";
  await ok("design","open","--text",design,"--name","edit.v");
  const beforeUnsupported = await ok("focus","list");
  await fails("UNSUPPORTED_FOR_MODULE","view","mode","hierarchy-overview");
  assert.deepEqual(await ok("focus","list"),beforeUnsupported);
  await ok("timing","open","--text","@module top\npoint at rt slack kind\nn 0.25 0.20 -0.05 net\n","--name","nav.rpt");
  const netTiming = (await ok("inspect","show","net:n","--tab","timing")).timing;
  assert.equal(netTiming.slack,-0.05);
  await ok("selection","set","net:n");
  assert.match(await page.locator('#selectionDetails [data-inspector-section="timing"]').innerText(),/-0\.05/);
  const results = await ok("search","find","u1");
  const hit = results.find(r => r.target.kind === "cell");
  assert.ok(hit);
  await ok("search","open",hit.id);
  assert.equal((await ok("selection","get")).selection.name,"u1");
  await ok("selection","zoom");
  assert.equal(await ok("inspect","copy","cell:u1"),"u1");
  assert.equal((await ok("inspect","show","cell:u1","--tab","source")).source.name,"u1");
  assert.ok((await ok("inspect","tooltip","cell:u1")).text);
  assert.match((await ok("inspect","tooltip",JSON.stringify({id:"cell:u1",pin:"A"}))).text,/A/);
  await fails("PIN_NOT_FOUND","inspect","tooltip",JSON.stringify({id:"cell:u1",pin:"missing"}));
  const fanout = await ok("inspect","connections","cell:u1","--group","fanout");
  assert.ok(fanout.items.some(target => target.id === "cell:u2"));
  await ok("search","clear");
  await fails("OBJECT_NOT_FOUND","search","open","missing");
  await ok("selection","clear");
  assert.equal((await ok("selection","get")).selection,null);
  await fails("NO_SELECTION","selection","zoom");
  await ok("selection","set","cell:u1");
  await ok("view","focused");
  await ok("view","whole");
  await ok("search","find","u1");
  assert.deepEqual((await ok("focus","replace",hit.id)).roots,["cell:u1"]);
  assert.deepEqual((await ok("focus","add","cell:u2")).roots.sort(),["cell:u1","cell:u2"]);
  assert.equal((await ok("focus","activate","cell:u1")).active,"cell:u1");
  assert.deepEqual((await ok("focus","list","--filter","u2")).roots,["cell:u2"]);
  assert.equal((await ok("focus","depth","--fanin","0","--fanout","2")).fanin,0);
  assert.deepEqual((await ok("focus","remove","cell:u2")).roots,["cell:u1"]);
  await ok("focus","clear");
  await fails("ROOT_NOT_FOUND","focus","activate","cell:u1");
  await ok("viewport","fit");
  const start = await ok("viewport","get");
  const panned = await ok("viewport","pan","12","8");
  assert.ok(panned.x !== start.x && panned.y !== start.y);
  const zoom = await ok("viewport","zoom","1.2","--at","13","15");
  assert.ok(zoom.scale > panned.scale);
  // SVG matrices use single-precision components. Restoring a saved frame
  // through the browser may introduce a sub-pixel rounding difference.
  const checkScale = async expected => {
    const { scale } = await ok("viewport","get");
    assert.ok(Math.abs(scale / expected - 1) < 1e-7, `restored scale ${scale} differs from ${expected}`);
  };
  await ok("history","back");
  await checkScale(panned.scale);
  await ok("history","forward");
  await checkScale(zoom.scale);
  assert.ok((await page.locator("#schematicMount svg").count()) > 0);
  await fails("INVALID_ARGUMENT","viewport","zoom","0");
  const providers = await ok("layout","providers");
  assert.ok(providers.some(p => p.id === "native-layered"));
  await ok("layout","provider","native-layered");
  await fails("INVALID_ARGUMENT","layout","provider","missing");
  await ok("display","aliases","on"); await ok("display","hubs","off");
  await ok("display","symbols","conventional");
  assert.deepEqual(await ok("display","renderer","canvas"), { preference: "canvas", backend: "canvas" });
  await page.locator("#schematicMount[data-render-backend=canvas]").waitFor();
  await fails("INVALID_ARGUMENT", "display", "renderer", "invalid");
  assert.deepEqual(await ok("display","renderer","auto"), { preference: "auto", backend: "svg" });
  assert.equal(await page.locator("#rendererSelect").inputValue(), "auto");
  assert.equal(await page.locator("#schematicMount").getAttribute("data-render-backend"), "svg");
  assert.deepEqual(await ok("display","renderer","svg"), { preference: "svg", backend: "svg" });
  await fails("INVALID_ARGUMENT","layout","spacing","--wire","32");
  assert.deepEqual(await ok("layout","spacing","--cell","32"), {cell:32});
  assert.ok(await page.locator("#showAliasesInput").isChecked());
  await fails("ADJUST_DISABLED","adjust","size","cell:u1","125","65");
  await ok("adjust","mode","on");
  const moved = await ok("adjust","move","cell:u1","149","139");
  assert.ok(moved.position);
  assert.deepEqual((await ok("adjust","size","cell:u1","125","65")).size,{width:125,height:65});
  assert.equal((await ok("adjust","property","cell:u1","label","moved cell")).properties.label,"moved cell");
  assert.equal((await ok("adjust","pin","cell:u1","A","output")).pins.A,"output");
  assert.equal((await ok("net","route","n","off")).enabled,false);
  assert.equal((await ok("net","route","n","on")).enabled,true);
  if (scratch) {
    const path = scratch + "/navigation-golden.json";
    const saved = await ok("golden","save","--out",path,"--overwrite");
    assert.ok(saved.bytes > 0);
    await ok("layout","reset-overrides");
    await ok("golden","load",path);
    const golden = await ok("inspect","show","cell:u1");
    assert.ok(golden.summary.some(([key,value]) => key === "Label" && value === "moved cell"));
  }
  await ok("adjust","reset-size","cell:u1"); await ok("adjust","reset-properties","cell:u1");
  await ok("adjust","reset-pins","cell:u1");
  await ok("layout","reset-overrides");
  await ok("design","open","--text",design + "\n" + design.replace("module top","module peer"),"--name","compare.v");
  const originalModule = (await ok("design","info")).moduleName;
  await ok("compare","enter");
  await ok("compare","sync-viewport","off");
  await ok("compare","sync-selection","off");
  await ok("compare","sync-roots","off");
  const left = (await ok("selection","set","cell:u1","--side","A")).selection;
  assert.equal(left.side,"A");
  await ok("compare","side","B");
  const stale = await fails("STALE_REFERENCE","selection","set",JSON.stringify(left),"--side","B");
  assert.equal(stale.error.details.requestId,stale.requestId);
  assert.equal(stale.error.details.side,"B");
  assert.equal(stale.error.details.error.code,"STALE_REFERENCE");
  const right = (await ok("selection","set","cell:u2")).selection;
  assert.equal(right.side,"B");
  assert.deepEqual((await ok("selection","get","--side","A")).selection,left);
  await ok("compare","side","A");
  const changed = (await ok("selection","set","cell:u1","--side","B")).selection;
  await ok("history","back");
  assert.deepEqual((await ok("selection","get","--side","A")).selection,left);
  assert.deepEqual((await ok("selection","get","--side","B")).selection,right);
  await ok("history","forward");
  assert.deepEqual((await ok("selection","get","--side","B")).selection,changed);
  await ok("history","back");
  await ok("compare","side","A");
  await ok("view","focused");
  assert.deepEqual((await ok("focus","list","--side","A")).roots,["cell:u1"]);
  assert.deepEqual((await ok("focus","list","--side","B")).roots,[]);
  assert.equal((await ok("compare","status")).side,"A");
  await ok("view","whole");
  await ok("compare","side","B");
  assert.equal((await ok("selection","clear","--side","B")).selection,null);
  assert.deepEqual((await ok("selection","get","--side","A")).selection,left);
  assert.equal(await page.locator('#leftSchematicMount [data-node-id="cell:u1"].is-selected').count(),1);
  assert.equal(await page.locator("#rightSchematicMount .is-selected").count(),0);
  const leftViewport = await ok("viewport","get","--side","A");
  const peers = await ok("inspect","connections","cell:u1","--side","B","--group","fanout");
  await ok("inspect","follow",JSON.stringify(peers.items.find(item => item.id === "cell:u2")),"--side","B");
  assert.deepEqual(await ok("viewport","get","--side","A"),leftViewport);
  const sideModule = (await ok("compare","status")).applied.B;
  const moduleHit = (await ok("search","find",sideModule)).find(hit => hit.target.kind === "module");
  assert.equal(moduleHit.side,"B");
  assert.equal((await ok("search","open",moduleHit.id)).selection,null);
  await ok("focus","replace","cell:u1","--side","A");
  assert.deepEqual((await ok("focus","list","--side","A")).roots,["cell:u1"]);
  assert.deepEqual((await ok("focus","list","--side","B")).roots,[]);
  await ok("focus","clear","--side","A");
  assert.deepEqual((await ok("focus","list","--side","A")).roots,[]);
  const beforeLeft = await ok("viewport","get","--side","A");
  await ok("viewport","pan","10","-5","--side","B");
  assert.deepEqual(await ok("viewport","get","--side","A"),beforeLeft);
  await ok("compare","exit");
  assert.equal((await ok("design","info")).moduleName,originalModule);
  const busDesign = "module top(input [7:0] a, output [3:0] hi,lo); assign hi=a[7:4]; assign lo=a[3:0]; endmodule";
  await ok("design","open","--text",busDesign,"--name","bus-ranges.v");
  const range = (await ok("selection","set","net:a[7:4]")).selection;
  assert.equal(range.name,"a[7:4]");
  assert.deepEqual((await ok("selection","get")).selection,range);
  const rangeLoads = await ok("inspect","connections",JSON.stringify(range),"--group","load");
  assert.equal(rangeLoads.total,4);
  assert.ok(rangeLoads.items.every(row => row.peerTargets.every(target => target.id.startsWith("output:hi_"))));
  assert.match(await page.locator("#selectionDetails").innerText(),/a\[7:4\]/);
  const edgeCount = await page.locator("#schematicMount .edge").count();
  await fails("INVALID_ARGUMENT","net","route","a[7:4]","off");
  assert.equal(await page.locator("#schematicMount .edge").count(),edgeCount);
  const invalidRange = await fails("OBJECT_NOT_FOUND","selection","set","net:a[19:18]");
  assert.deepEqual((await ok("selection","get")).selection,range);
  const failures = (await ok("log","list","--level","error")).filter(entry => entry.details?.requestId === invalidRange.requestId);
  assert.equal(failures.length,1);
  const failure = failures[0];
  assert.equal(failure.details.operation,"selection set");
  assert.equal(failure.details.error.code,"OBJECT_NOT_FOUND");
  assert.ok(failure.details.error.stack);
  await ok("log","detail",String(failure.sequence));
  const logDetails = page.locator(`[data-log-sequence="${failure.sequence}"] details`);
  assert.equal(await logDetails.getAttribute("open"),"");
  assert.match(await logDetails.innerText(),/OBJECT_NOT_FOUND/);
  const exportedLog = await ok("log","copy");
  const exportedFailure = exportedLog.text.split("\n").filter(Boolean).map(line => JSON.parse(line))
    .find(entry => entry.details?.requestId === invalidRange.requestId);
  assert.deepEqual(exportedFailure.details,failure.details);

  const hierarchyDesign = `module top(input a, output y);
  wire middle;
  child u_left(.a(a), .y(middle));
  child u_right(.a(middle), .y(y));
endmodule
module child(input a, output y);
  BUF_X1 gate0(.A(a), .Z(y));
endmodule`;
  await ok("design","open","--text",hierarchyDesign,"--name","projected-selection.v");
  await ok("path","add","start","top/a");
  await ok("path","add","end","top/y");
  assert.equal((await ok("path","apply","--cross-hierarchy")).status,"complete");
  await page.locator('#pathReportDialog [data-path-action="close-report"]').click();
  const gates = page.locator('#schematicMount [data-kind="cell"][data-label="gate0"]');
  assert.equal(await gates.count(),2);
  const projectedId = (await gates.evaluateAll(nodes => nodes.map(node => node.dataset.nodeId)))
    .find(id => id.includes('"u_right"'));
  assert.ok(projectedId);
  await ok("viewport","fit");
  await page.locator(`#schematicMount [data-node-id=${JSON.stringify(projectedId)}] .node-shape`).first().click();
  const projected = (await ok("selection","get")).selection;
  assert.deepEqual([projected.id,projected.name,projected.moduleName,projected.occurrencePath],
    [projectedId,"gate0","child",["u_right"]]);
  assert.deepEqual((await ok("selection","set",JSON.stringify(projected))).selection,projected);
  assert.equal(await page.locator("#focusSelectedButton").isEnabled(),true);
  await ok("selection","zoom");
  assert.match(await page.locator("#statusBar").innerText(),/Focused gate0/);
  const staleProjection = await fails("STALE_REFERENCE","selection","set",
    JSON.stringify({...projected,occurrencePath:["u_left"]}));
  assert.deepEqual((await ok("selection","get")).selection,projected);
  const projectionFailure = (await ok("log","list","--level","error"))
    .filter(entry => entry.details?.requestId === staleProjection.requestId);
  assert.equal(projectionFailure.length,1);
  assert.equal(projectionFailure[0].details.error.code,"STALE_REFERENCE");
  assert.ok(projectionFailure[0].details.error.stack);
  await ok("log","detail",String(projectionFailure[0].sequence));
  assert.match(await page.locator(`[data-log-sequence="${projectionFailure[0].sequence}"] details`).innerText(),/STALE_REFERENCE/);
  const projectionLog = (await ok("log","copy")).text.split("\n").filter(Boolean).map(line => JSON.parse(line));
  assert.deepEqual(projectionLog.find(entry => entry.details?.requestId === staleProjection.requestId)?.details,
    projectionFailure[0].details);

  await ok("aig","open",project + "/examples/aig_mapped_names.blif");
  await ok("selection","set","n0");
  const oldAig = (await ok("selection","get")).selection;
  const secondAig = (await ok("selection","set",JSON.stringify({sourceId:"n1"}))).selection;
  assert.notEqual(oldAig.id,secondAig.id);
  assert.ok(oldAig.graphId);
  assert.equal(await ok("inspect","copy",JSON.stringify({...oldAig,field:"mapping"})),"demo/input_a");
  assert.ok((await ok("inspect","show","n0")).source);
  assert.ok((await ok("inspect","connections","n0","--group","outgoing")).total >= 1);
  await ok("focus","replace",oldAig.id,secondAig.id);
  assert.deepEqual((await ok("focus","list")).roots.sort(),[oldAig.id,secondAig.id].sort());
  await ok("focus","clear");
  await ok("aig","open",project + "/examples/aig_mapped_names.blif");
  await fails("STALE_REFERENCE","selection","set",JSON.stringify(oldAig));
  await verifyAigNavigation({page,project,ok,fails,scratch,command});
  await verifyAigPathCommands({page,project,command});
  return {commands:[...verified].sort(),occurrences:choices.map(x => x.occurrencePath),restoredViewport:zoom};
}

async function verifyAigNavigation({page, project, ok, fails, scratch, command}) {
  const file = project + "/examples/aig_mapped_names.blif";
  const ref = JSON.stringify;
  const selected = value => ok("selection","set",ref(value)).then(result => result.selection);
  for (const invalid of [{sourceId:"demo/input_a"}, {mappedName:"n0"}, {localId:"n0"}]) {
    await fails("OBJECT_NOT_FOUND","selection","set",ref(invalid));
  }
  await fails("AMBIGUOUS_OBJECT","selection","set",ref({mappedName:"demo/parity"}));
  await ok("aig","open","--text","# n0 n1\n.model both\n.inputs n0 n1\n.outputs y\n.names n0 n1 y\n11 1\n.end","--name","both.blif");
  assert.equal((await selected({sourceId:"n1"})).id,"n2");
  assert.equal((await selected({mappedName:"n1"})).id,"n1");
  await ok("aig","open",project + "/tests/fixtures/aig/ci_metadata.blif");
  const definition = await selected({sourceId:"node_30"});
  assert.equal(await ok("inspect","copy",ref({...definition,field:"definition"})),"node_30");
  assert.equal(await ok("inspect","copy",ref({...definition,field:"source",index:0})),"alias30");
  const opened = await ok("aig","open",file);
  const first = await selected({localId:"n1",sourceRevision:opened.sourceRevision,documentId:opened.documentId,graphId:opened.graphId});
  assert.equal(first.sourceRevision,opened.sourceRevision);
  await ok("level","open",project + "/examples/aig_mapped_names.level");
  await fails("STALE_REFERENCE","selection","set",ref(first));
  await fails("STALE_REFERENCE","selection","set",ref({localId:"n1",sourceRevision:opened.sourceRevision}));
  await ok("path","apply","--from","n1","--to","po0");
  await selected({localId:"n1"});
  await fails("OUTSIDE_PATH","inspect","follow","po1");
  assert.equal((await ok("selection","get")).selection.id,"n1");
  await selected({localId:"po1"});
  await fails("OUTSIDE_PATH","selection","zoom");
  await ok("search","find","demo/parity");
  await fails("OUTSIDE_PATH","search","open","po1");
  assert.equal((await ok("inspect","follow","po0")).selection.id,"po0");
  const edge = (await ok("inspect","follow",ref({nodeId:"po0",slot:0}))).selection;
  assert.equal(edge.kind,"edge");
  await fails("FIELD_NOT_FOUND","inspect","copy",ref({...edge,field:"definition"}));
  await ok("path","clear");
  await ok("aig","open",file,"--view","search-first");
  const beforeCancel = await page.locator("#statusBar").innerText();
  assert.equal((await ok("aig","cancel-import")).cancelled,false);
  assert.equal(await page.locator("#statusBar").innerText(),beforeCancel);
  if (scratch) {
    const output = join(scratch,"unavailable-aig.svg");
    await fails("AIG_EMPTY_VIEW","svg","export","--out",output);
    await assert.rejects(readFile(output), {code:"ENOENT"});
    await writeFile(output,"preserve this drawing");
    await fails("AIG_EMPTY_VIEW","svg","export","--out",output);
    assert.equal(await readFile(output,"utf8"),"preserve this drawing");
  }
  await selected({localId:"n1"});
  await page.evaluate(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(...args) {
      if (!args[0]?.dot) return send.apply(this,args);
      Worker.prototype.postMessage = send;
      window.zoomHeld = true;
    };
  });
  const zoom = await command("--async","selection","zoom");
  await page.waitForFunction(() => window.zoomHeld);
  assert.equal((await ok("activity","cancel",zoom.requestId)).cancelled,true);
  const cancelled = await command("job","wait",zoom.requestId);
  assert.equal(cancelled.status,"cancelled");
  assert.equal((await ok("focus","list")).mode,"search-first");
  assert.ok(await page.locator("#moduleBackButton").isDisabled());
  assert.ok(!(await ok("log","list","--level","error")).some(row => row.details?.requestId === zoom.requestId));
  await ok("selection","zoom");
  assert.equal((await ok("focus","list")).mode,"focused");
  assert.equal(await page.locator('[data-aig-node="n1"]').count(),1);
  const inject = () => page.evaluate(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(...args) {
      if (!args[0]?.dot) return send.apply(this,args);
      Worker.prototype.postMessage = send;
      throw new Error("Injected navigation error",{cause:new Error("layout worker")});
    };
  });
  await inject();
  const failed = await fails(null,"view","whole");
  assert.equal((await ok("focus","list")).mode,"focused");
  const log = (await ok("log","list","--level","error")).filter(row => row.message.includes("Injected navigation error"));
  assert.equal(log.length,1);
  const [entry] = log;
  assert.equal(entry.details.requestId,failed.requestId);
  assert.ok(entry.details.error.stack && entry.details.documentId && entry.details.operation && entry.details.code);
  assert.equal(entry.details.error.cause.message,"layout worker");
  await ok("log","detail",String(entry.sequence));
  assert.match(await page.locator(`[data-log-sequence="${entry.sequence}"] details`).innerText(),/Injected navigation error/);
  assert.deepEqual((await ok("log","copy")).text.split("\n").filter(Boolean).map(JSON.parse)
    .find(row => row.sequence === entry.sequence).details,entry.details);
  await inject();
  await fails(null,"focus","depth","--fanout","0");
  assert.notEqual((await ok("focus","list")).fanout,0);
  await ok("history","back");
  assert.equal((await ok("focus","list")).mode,"search-first");
  // Cached geometry should still surface an error in the candidate SVG mount.
  await page.evaluate(() => {
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype,"innerHTML");
    Object.defineProperty(Element.prototype,"innerHTML",{...descriptor,set(value) {
      if (typeof value === "string" && value.includes("data-aig-node=") && this.localName === "div") {
        Object.defineProperty(Element.prototype,"innerHTML",descriptor);
        throw new Error("Injected navigation render error");
      }
      descriptor.set.call(this,value);
    }});
  });
  const rejected = await fails(null,"history","forward");
  assert.match(rejected.error.message,/Injected navigation render error/);
  assert.equal((await ok("focus","list")).mode,"search-first");
  assert.ok(await page.locator("#moduleForwardButton").isEnabled());
  await ok("history","forward");
  assert.equal((await ok("focus","list")).mode,"focused");

  // A dormant graph must retain the mode in force when it was appended.
  const layouts = () => page.evaluate(() => window.workbenchWorkerCounts?.["graphviz_worker.js"]?.created);
  const before = await layouts();
  await ok("aig","import-mode","search-first");
  await ok("aig","add",file);
  const graphs = await ok("module","list");
  assert.equal(graphs.length,2);
  await ok("aig","import-mode","normal");
  await ok("module","open",graphs[1].id);
  assert.equal((await ok("focus","list")).mode,"search-first");
  assert.equal(await page.locator("#schematicMount [data-aig-node]").count(),0);
  assert.equal(await layouts(),before);
  await ok("module","open",graphs[0].id);
  assert.equal((await ok("focus","list")).mode,"focused");
}
