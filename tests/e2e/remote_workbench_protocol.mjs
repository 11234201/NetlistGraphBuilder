import assert from "node:assert/strict";
import test from "node:test";
import {verifyWorkbenchClients} from "./remote_workbench_clients.mjs";
import {openStream} from "./workbench_event_stream.mjs";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { access, chmod, copyFile, mkdir, mkdtemp, open, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { createFileIrReader } from "../../src/foundation/file_ir_frames.js";

const run = promisify(execFile);
const project = fileURLToPath(new URL("../..",import.meta.url));
const binary = resolve(process.argv[2] || join(project,"build/native/ngb"));
const python = process.argv[3] || "/usr/bin/python3";
const cap = 512 * 1024;

// This process-wide limit must fit the protocol failure logs too. The 1 MiB
// SVG export still fails halfway with EFBIG in the production write path.
const limitedExec = [
  "import os, resource, signal, sys",
  "signal.signal(signal.SIGXFSZ, signal.SIG_IGN)",
  "resource.setrlimit(resource.RLIMIT_FSIZE, (int(sys.argv[1]),int(sys.argv[1])))",
  "os.execv(sys.argv[2],sys.argv[2:])"
].join("\n");

function post(address, payload, includeStatus = false) {
  const body = JSON.stringify(payload);
  return new Promise((resolvePost,reject) => {
    const headers = {"Content-Type":"application/json","Content-Length":Buffer.byteLength(body)};
    if (address.port && !address.headers) headers.origin = "http://127.0.0.1:" + address.port;
    Object.assign(headers, address.headers);
    const req = request({...address,method:"POST",headers,agent:false}, res => {
      const parts = [];
      res.on("data",chunk=>parts.push(chunk));
      res.on("error",reject);
      res.on("end",()=>{
        try {
          const data = JSON.parse(Buffer.concat(parts).toString());
          resolvePost(includeStatus ? {status:res.statusCode, data} : data);
        }
        catch (error) { reject(error); }
      });
    });
    req.setTimeout(7000,()=>req.destroy(new Error("Workbench protocol timeout")));
    req.on("error",reject);
    req.end(body);
  });
}

function protocolLogs(dir, adapter) {
  return join(process.env.NGB_RELEASE_AUDIT ? process.env.NGB_RELEASE_EVIDENCE : dir, "logs-" + adapter);
}

async function start(adapter, dir, roots, defaultState=false, cwd=dir) {
  let stateFile=defaultState ? undefined : join(roots[0] || dir,adapter+".state");
  const app=adapter==="elf" ? [join(dir,"deploy/ngb")] : adapter==="python" ?
    [python,join(project,"tools/serve.py")] : [process.execPath,join(project,"tools/serve.mjs")];
  const options={cwd,env:{...process.env,NGB_LOG_DIR:protocolLogs(dir, adapter)}};
  if (adapter==="elf" || adapter==="python") options.env.PATH="/nonexistent";
  const stateArgs=defaultState ? ["--interactive"] : ["--no-interactive","--state-file",stateFile];
  const child=spawn(python,["-c",limitedExec,String(cap),...app,"start","--no-open",
    "--port","0",...stateArgs,...roots.flatMap(root=>["--browse-root",root])],options);
  if(!defaultState)child.stdin.end();
  const done=once(child,"close");
  let output="",errorOutput="";
  child.stdout.on("data",chunk=>{output+=chunk;});
  child.stderr.on("data",chunk=>{errorOutput=(errorOutput+chunk).slice(-5000);});
  try{
    const end=Date.now()+10000;
    while(!output.includes("\n") && child.exitCode===null && Date.now()<end) await sleep(20);
    if(!output.includes("\n"))throw new Error(adapter+" failed to start: "+errorOutput);
    const ready=JSON.parse(output.trim());
    assert.equal(ready.event,"ready");
    stateFile=ready.stateFile;
    const state=JSON.parse(await readFile(stateFile,"utf8"));
    const token=new URLSearchParams(new URL(ready.pairUrl).hash.slice(1)).get("ngb");
    const admin=(op,fields={})=>post({socketPath:state.control,path:"/"},{version:1,op,...fields});
    const page=(identity,op,fields={})=>post({hostname:"127.0.0.1",port:ready.port,path:"/__ngb/workbench"},{version:1,op,...identity,...fields});
    const register=async (capabilities={fileIr:1})=>{
      const identity=await page({},"join",{token,...capabilities});
      assert.equal(identity.fileInput,capabilities.fileIr===1 ? "ir-v1" : undefined);
      return identity;
    };
    const browserResponse=payload=>post({hostname:"127.0.0.1",port:ready.port,path:"/__ngb/workbench"},payload,true);
    async function stop() {
      if(child.exitCode!==null || child.signalCode!==null)return;
      await run(app[0],[...app.slice(1),"stop","--state-file",stateFile],options);
      await done;
      assert.equal(output.trim().split(/\r?\n/).length,1,"redirected launcher emits one ready record");
      await assert.rejects(access(state.control),{code:"ENOENT"});
      await assert.rejects(access(stateFile),{code:"ENOENT"});
      await assert.rejects(register(),{code:"ECONNREFUSED"});
    }
    const status=()=>run(app[0],[...app.slice(1),"status","--state-file",stateFile],options);
    const cleanup=async()=>{if(child.exitCode===null && child.signalCode===null){child.kill();await done;}};
    const stream = lastId => openStream(ready.port,token,lastId,"page,job");
    const shell = (fields, extra = {}) => post({hostname:"127.0.0.1",port:ready.port,path:"/api/workbench/command",
      headers:{authorization:"Bearer "+token, ...extra}}, {version:1,...fields}, true);
    const cli = argv => run(app[0],[...app.slice(1),"cmd","--state-file",stateFile,...argv],{...options,timeout:5000})
      .then(reply => JSON.parse(reply.stdout));
    return {admin,page,register,browserResponse,stop,stateFile,status,cleanup,shell,stream,cli,
      assertRedacted:text=>assert.ok(!text.includes(token),"Pairing credential leaked")};
  }catch(e){child.kill();await done;throw e;}
}

async function inputFrame(s,page,id,inputId,index=0,op="input-ir") {
  for(let attempt=0;attempt<30;attempt++) {
    const reply=await s.page(page,op,{id,inputId,index});
    if(!reply.pending) return reply;
    assert.ok(["read","parse"].includes(reply.progress?.phase));
  }
  throw new Error("IR response timeout: "+id);
}

async function readInput(s,page,id,source,op="input-ir") {
  const read=createFileIrReader(source);
  for(let index=0;;index++) {
    const {frame,error}=await inputFrame(s,page,id,source.id,index,op);
    assert.ok(frame,error?.code);
    assert.equal(frame.index,index);
    const result=read(frame);
    if(!index) {
      const retry=await inputFrame(s,page,id,source.id,index,op);
      assert.deepEqual(retry.frame,frame,"same-frame retry must be idempotent");
    }
    if(frame.done) return {model:result,frames:index+1};
  }
}

async function check(adapter,s,dir,roots,t){
  const available=(...args)=>s.admin("command",{id:"catalogue-scope",argv:["commands","--available",...args]});
  const names=reply=>reply.result.map(row=>row.name);
  await t.test(adapter+" R01 catalogue is usable before pairing",async()=>{
    const reply=await available();
    assert.equal(reply.status,"committed");
    assert.ok(names(reply).includes("page new"));
    assert.ok(reply.result.every(row=>row.target!=="page" && row.capability==="v1"));
    assert.equal((await available("--page","missing")).error.code,"PAGE_UNAVAILABLE");
  });
  await t.test(adapter+" LS-03/04/05 authenticated shell, deferred replacement, context and SSE replay", async scope=>{
    const stream = await s.stream();
    scope.after(()=>stream.close());
    const focus = ["--deferred","focus","replace","门1","--fanin","2","--fanout","3","--occurrence",'["cpu"]'];
    const submit = (id, argv) => s.shell({op:"command", id, argv}).then(reply=>reply.data);
    const status = id => s.shell({op:"status", id}).then(reply=>reply.data);
    const observed = [];
    const take = async (type, id) => {
      const event = await stream.next();
      assert.equal(event.type,type);
      if (id) assert.equal(event.requestId,id);
      assert.ok(event.sessionId);
      s.assertRedacted(JSON.stringify(event));
      observed.push(event);
      return event;
    };
    for (const headers of [{authorization:"Bearer wrong"},{host:"example.test"},{origin:"http://example.test"},
                           {"sec-fetch-site":"cross-site"}]) {
      assert.equal((await s.shell({op:"command",argv:focus},headers)).status,403);
    }
    for (const argv of [["fs","pwd"],["design","open","private.v"],["page","new"],["adjust","mode","on"]])
      assert.equal((await submit("forbidden",argv)).error.code,"ACCESS_DENIED");
    for (const argv of [["--deferred","selection","set","a"],["--supersede","path","apply"],
                        ["path","apply","--local","--cross-hierarchy"]])
      assert.equal((await submit("invalid",argv)).error.code,"INVALID_ARGUMENT");
    assert.equal((await submit("oversized",["--deferred","module","open","x".repeat(65536)])).error.code,"REQUEST_LIMIT");
    assert.equal((await submit("early",["module","open","top"])).error.code,"PAGE_NOT_CONNECTED");
    const first = await s.cli(["--deferred","module","open","top"]);
    assert.equal(first.status,"queued"); assert.equal(first.page,null);
    assert.equal((await take("job.accepted",first.requestId)).pageId,null);
    const pending = await submit("intent",focus);
    assert.equal(pending.status,"queued");
    assert.deepEqual(await submit("intent",focus),pending);
    assert.equal((await take("job.cancelled",first.requestId)).supersededBy,"intent");
    assert.equal((await status(first.requestId)).error.code,"CANCELLED");
    const accepted = await take("job.accepted","intent");
    const page = await s.register();
    let left = false;
    scope.after(()=>left ? undefined : s.page(page,"leave"));
    assert.equal((await take("page.connected")).pageId,page.page);
    const send = (op,fields={})=>s.page(page,op,fields);
    const context = version=>({documentVersion:version,mode:"Single",moduleName:"cpu",source:"sensitive source text"});
    await send("context-update",{context:context(4)});
    const changed = await take("page.context");
    assert.equal(changed.documentVersion,4); assert.equal(changed.moduleName,"cpu");
    assert.ok(!JSON.stringify(changed).includes("sensitive source"));
    await send("context-update",{context:context(3)});
    assert.equal((await send("context-update",{context:context("bad")})).error.code,"INVALID_ARGUMENT");
    assert.equal((await submit("intent",focus)).page,page.page);
    assert.equal((await send("poll",{lane:"cancel"})).job,undefined);
    const active = (await send("poll",{lane:"work"})).job;
    assert.equal(active.currentContext,true);
    assert.equal(active.id,"intent"); assert.equal(active.opts.deferred,true); assert.equal(active.opts.async,true);
    assert.deepEqual([active.opts.occurrence,active.opts.fanin,active.opts.fanout],['["cpu"]',"2","3"]);
    assert.equal((await send("grant",{id:active.id})).granted,true);
    assert.equal((await status(active.id)).documentVersion,4,"Deferred work binds to its execution scope");
    assert.equal((await send("grant",{id:active.id,context:context(99)})).granted,true);
    const path = ["--supersede","--async","path","apply","--from",'["a"]',"--to","z","--through","u","--cross-hierarchy"];
    assert.equal((await submit("second",path)).documentVersion,4);
    await take("job.accepted","second");
    const interrupt = (await send("poll",{lane:"cancel"})).job;
    assert.equal(interrupt.name,"activity cancel"); assert.deepEqual(interrupt.args,["intent"]);
    assert.equal(interrupt.currentContext,true);
    assert.equal(interrupt.opts.supersededBy,"second");
    await send("grant",{id:interrupt.id});
    await send("ack",{id:interrupt.id,result:{cancelled:true}});
    await submit("final",path);
    assert.equal((await take("job.cancelled","second")).supersededBy,"final");
    await take("job.accepted","final");
    assert.equal((await send("poll",{lane:"cancel"})).job,undefined);
    await send("ack",{id:"intent",error:{code:"CANCELLED",message:"private error"}});
    const cancelled = await take("job.cancelled","intent");
    assert.deepEqual(cancelled.error,{code:"CANCELLED"});
    await send("context-update",{context:context(5)});
    await take("page.context");
    const delivery = (await send("poll",{lane:"work"})).job;
    assert.equal(delivery.id,"final"); assert.equal(delivery.opts.from,'["a"]');
    assert.equal(delivery.currentContext,true);
    assert.equal(delivery.opts["cross-hierarchy"],true);
    await send("grant",{id:"final"});
    assert.equal((await status("final")).documentVersion,5,"Navigation adopts the current document at grant");
    await send("ack",{id:"final",result:{text:"private result"}});
    const completed = await take("job.completed","final");
    assert.equal(completed.status,"committed"); assert.ok(!("result" in completed));
    assert.equal((await status("final")).documentVersion,5);
    assert.equal((await send("events-publish",{event:{topic:"job",type:"job.failed"}})).error.code,"INVALID_ARGUMENT");
    await submit("missing",focus);
    await take("job.accepted","missing");
    await send("poll",{lane:"work"}); await send("grant",{id:"missing"});
    await send("ack",{id:"missing",error:{code:"OBJECT_NOT_FOUND",message:"private details"}});
    assert.deepEqual((await take("job.failed","missing")).error,{code:"OBJECT_NOT_FOUND"});
    const replay = await s.stream(accepted.eventId);
    scope.after(()=>replay.close());
    for (const event of observed.slice(observed.indexOf(accepted) + 1)) assert.deepEqual(await replay.next(),event);
    const liveFrom = observed.length;
    const other = await s.register();
    await take("page.connected");
    const otherCommand = await submit("other",["module","open","cpu","--page",other.page]);
    assert.equal(otherCommand.page,other.page);
    await take("job.accepted","other");
    await submit("current",["--supersede","view","whole","--page",page.page]);
    await take("job.accepted","current");
    assert.equal((await status("other")).status,"queued");
    assert.equal((await send("poll",{lane:"work"})).job.id,"current");
    await send("context-update",{context:context(6)});
    await take("page.context");
    await s.admin("command",{argv:["job","cancel","current"]});
    assert.equal((await take("job.cancelled","current")).documentVersion,5,"Cancelled delivery keeps its original scope");
    assert.equal((await send("grant",{id:"current",context:context(100)})).granted,false);
    const listed = (await s.admin("command",{argv:["page","list"]})).result;
    assert.equal(listed.find(p=>p.id === page.page).documentVersion,6,"Delayed grant may not replace active context");
    await s.page(other,"leave");
    assert.equal((await take("page.disconnected")).pageId,other.page);
    await take("job.cancelled","other");
    await s.admin("command",{argv:["--request-id","private-job","page","new"]});
    assert.equal((await status("private-job")).error.code,"ACCESS_DENIED");
    assert.equal((await submit("forbidden",["job","status","private-job"])).error.code,"ACCESS_DENIED");
    for (const [index, argv] of [["path","add","start","a"],["path","apply"],["adjust","mode","on"]].entries()) {
      const id = "incremental-"+index;
      await s.admin("command",{id,argv,page:page.page});
      await take("job.accepted",id);
      await send("context-update",{context:context(7+index)});
      await take("page.context");
      assert.equal((await send("poll",{lane:"work"})).job,undefined);
      assert.equal((await take("job.failed",id)).error.code,"STALE_DOCUMENT");
    }
    for (const delivered of [false,true]) {
      const id = "race-"+delivered, next = id+"-next";
      await submit(id,focus);
      await take("job.accepted",id);
      assert.equal((await send("poll",{lane:"work"})).job.id,id);
      assert.equal((await send("grant",{id})).granted,true);
      await submit(next,path);
      await take("job.accepted",next);
      const stale = delivered && (await send("poll",{lane:"cancel"})).job;
      if (delivered) assert.deepEqual(stale.args,[id]);
      await send("ack",{id,result:{}});
      await take("job.completed",id);
      if (delivered) assert.equal((await send("grant",{id:stale.id})).granted,false);
      assert.equal((await send("poll",{lane:"cancel"})).job,undefined,"Completed navigation must retire unused interrupts");
      await s.admin("command",{argv:["job","cancel",next]});
      await take("job.cancelled",next);
    }
    await submit("bad-ack",focus);
    await take("job.accepted","bad-ack");
    const invalidPoll = await send("poll",{lane:"cancel",context:context("bad")});
    assert.equal((await send("poll",{lane:"work"})).job.id,"bad-ack");
    const invalidGrant = await send("grant",{id:"bad-ack",context:context(true)});
    assert.equal((await send("grant",{id:"bad-ack"})).granted,true);
    const invalidAck = await send("ack",{id:"bad-ack",context:context(99),error:"private error text"});
    const receipt = await status("bad-ack");
    assert.deepEqual([invalidPoll.error?.code, invalidGrant.error?.code, invalidAck.error?.code, receipt.status, receipt.documentVersion],
      ["INVALID_ARGUMENT","INVALID_ARGUMENT","INVALID_ARGUMENT","executing",9],
      "Malformed browser messages must leave the page scope and the pending receipt intact");
    await send("ack",{id:"bad-ack",error:{code:"private error text",message:"private details"}});
    const rejected = await take("job.failed","bad-ack");
    assert.deepEqual(rejected.error,{code:"COMMAND_FAILED"});
    assert.equal(rejected.documentVersion,9);
    // Both readers must consume the last frame before closing the sockets.
    // Otherwise leave can race an unread disconnect event and reset the stream.
    await send("leave");
    left = true;
    assert.equal((await take("page.disconnected")).pageId,page.page);
    for (const event of observed.slice(liveFrom)) assert.deepEqual(await replay.next(),event);
    const logs=protocolLogs(dir,adapter);
    const rows=(await Promise.all((await readdir(logs)).filter(name=>name.endsWith(".jsonl"))
      .map(name=>readFile(join(logs,name),"utf8")))).join("");
    s.assertRedacted(rows);
    assert.ok(!rows.includes("private error text"));
    const diagnostics = rows.trim().split(/\r?\n/).map(line=>JSON.parse(line).details);
    for (const operation of ["poll","grant","ack"]) {
      assert.ok(diagnostics.some(d=>d?.operation === operation && d.code === "INVALID_ARGUMENT" &&
        d.page === page.page && d.error?.message && (operation === "poll" || d.requestId === "bad-ack")),
        "Missing rejected browser message diagnostic for "+operation);
    }
    assert.match(rows,/shell\.fast-cmd/);assert.match(rows,/workbench\.context/);
  });
  const a=await s.register();
  await t.test(adapter+" rejects non-object requests and uses HTTP 403 for denied pairing",async()=>{
    const malformed=await s.browserResponse(null);
    assert.equal(malformed.status,400);
    assert.equal(malformed.data.error.code,"INVALID_ARGUMENT");
    const denied=await s.browserResponse({version:1,op:"join",token:"expired-test-pair"});
    assert.equal(denied.status,403);
    assert.equal(denied.data.error.code,"ACCESS_DENIED");
  });
  await s.page(a,"poll",{context:{mode:"Single",pickerState:"closed"}});
  assert.equal((await available()).page,a.page);
  const b=await s.register();
  await verifyWorkbenchClients({adapter, service:s, page:a, dir, project, t});
  const command=(id, ...argv)=>s.admin("command",{id,argv,page:a.page,cwd:roots[0]});
  const job=(op,id,...args)=>command("check-"+op,"job",op,id,...args);
  const poll=()=>s.page(a,"poll");
  const grant=(id)=>s.page(a,"grant",{id});
  const ack=(id,result)=>s.page(a,"ack",{id,result});
  const receipt=async(id,expected)=>assert.equal((await s.admin("status",{id})).status,expected);
  await t.test(adapter+" R17/R21 positional Compare sides survive delivery, failure and retries",async scope=>{
    const page=await s.register();
    scope.after(()=>s.page(page,"leave"));
    await s.page(page,"poll",{context:{mode:"Compare",documentVersion:1,documentId:"paired-netlists"}});
    const send=(id,...argv)=>s.admin("command",{id,argv,page:page.page,cwd:roots[0]});
    const commands=[["compare","module","A","eco"],["compare","side","B"],["compare","clear-timing","A"],
                    ["compare","design","B","--text","module eco; endmodule"]];
    for (const argv of commands) {
      const id="compare-target-"+argv[1];
      const queued=await send(id,...argv);
      assert.equal(queued.side,argv[2]);
      assert.equal((await s.page(page,"poll")).job.side,argv[2]);
      assert.equal((await s.page(page,"grant",{id})).granted,true);
      assert.equal((await s.page(page,"ack",{id,result:{}})).side,argv[2]);
    }
    const missing=["compare","design","B",join(roots[0],"missing-side.v")];
    const id="compare-side-read-failure";
    const failed=await send(id,...missing);
    assert.equal(failed.error.code,"ENOENT");
    assert.equal(failed.side,"B");
    assert.deepEqual(await send(id,...missing),failed);
    const logs=protocolLogs(dir, adapter);
    const files=(await readdir(logs)).filter(name=>name.endsWith(".error.jsonl"));
    const rows=(await Promise.all(files.map(file=>readFile(join(logs,file),"utf8"))))
      .flatMap(text=>text.trim().split("\n").filter(Boolean).map(line=>JSON.parse(line)))
      .filter(entry=>entry.details?.requestId===id);
    assert.equal(rows.length,1);
    const {details}=rows[0];
    assert.equal(details.operation,"compare design");
    assert.equal(details.page,page.page);
    assert.equal(details.documentId,"paired-netlists");
    assert.equal(details.side,"B");
    assert.equal(details.code,"ENOENT");
    assert.ok(details.error.message);
  });
  await t.test(adapter+" R21 queued picker actions cannot change a replacement document",async scope=>{
    const page = await s.register();
    scope.after(()=>s.page(page,"leave"));
    const change = version => ({mode:"Single", documentId:"doc-"+version, documentVersion:version, pickerState:"open"});
    const actions = [["files","browse"], ["files","choose","source.v"], ["files","cancel"]];
    for (const [index,argv] of actions.entries()) {
      const id = "picker-switch-"+index;
      await s.page(page,"poll",{context:change(index+1)});
      await s.admin("command",{page:page.page,id,argv});
      if (index === 1) {
        assert.equal((await s.page(page,"poll")).job.id,id);
        assert.equal((await s.page(page,"grant",{id,context:change(index+2)})).granted,false);
      } else {
        assert.equal((await s.page(page,"poll",{context:change(index+2)})).job,undefined);
      }
      const failed = await s.admin("status",{id});
      assert.equal(failed.error.code,"STALE_DOCUMENT");
      assert.equal(failed.documentVersion,index+1);
      assert.deepEqual(await s.admin("command",{page:page.page,id,argv}),failed);
      assert.equal((await s.page(page,"poll")).job,undefined);
    }
    const logs=protocolLogs(dir, adapter);
    const files=(await readdir(logs)).filter(name=>name.endsWith(".error.jsonl"));
    const entries=(await Promise.all(files.map(name=>readFile(join(logs,name),"utf8"))))
      .flatMap(data=>data.trim().split("\n").filter(Boolean).map(line=>JSON.parse(line)));
    for (const [index,argv] of actions.entries()) {
      const matching=entries.filter(entry=>entry.details?.requestId==="picker-switch-"+index);
      assert.equal(matching.length,1);
      const {details}=matching[0];
      assert.equal(details.code,"STALE_DOCUMENT");
      assert.equal(details.operation,argv.slice(0,2).join(" "));
      assert.equal(details.page,page.page);
      assert.equal(details.documentId,"doc-"+(index+1));
      assert.equal(details.documentVersion,index+1);
      assert.ok(details.error.message);
    }
  });
  await t.test(adapter+" page wait resolves a reserved or disconnected name to its original page ID",async()=>{
    const label="waiting-room";
    const reserved=(await command("new-waiting","page","new","--name",label)).result;
    const wait=()=>command("wait-by-name","page","wait",label);
    assert.equal((await wait()).status,"waiting");
    assert.equal((await wait()).page,reserved.id);
    const params=new URLSearchParams(reserved.href.split("#")[1]);
    const page=await s.page({},"join",{token:params.get("ngb"),fileIr:1,page:reserved.id,resume:params.get("resume")});
    const ready=await wait();
    assert.equal(ready.status,"committed");
    assert.equal(ready.page,reserved.id);
    await s.page(page,"leave");
    assert.equal((await wait()).status,"waiting");
    assert.equal((await command("missing-name","page","wait","absent-page")).error.code,"PAGE_UNAVAILABLE");
  });
  await t.test(adapter+" cancellation lane remains usable while normal page work is executing",async()=>{
    assert.equal(a.cancelLane,true);
    const nextWork=s.page(a,"poll",{lane:"work", waitMs:4000});
    const nextCancel=s.page(a,"poll",{lane:"cancel", waitMs:4000});
    await command("running-work","module","list");
    assert.equal((await nextWork).job.id,"running-work");
    assert.equal((await grant("running-work")).granted,true);
    await command("interrupt","analysis","cancel");
    assert.equal((await nextCancel).job.id,"interrupt");
    assert.equal((await grant("interrupt")).granted,true);
    await ack("interrupt",{cancelled:true});
    const activityCancel=s.page(a,"poll",{lane:"cancel", waitMs:4000});
    await command("cancel-active","activity","cancel","running-work");
    const {job:caller}=await activityCancel;
    assert.equal(caller.id,"cancel-active");
    assert.deepEqual(caller.args,["running-work"]);
    assert.equal((await grant(caller.id)).granted,true);
    await ack(caller.id,{cancelled:true,requestId:"running-work"});
    const cancelled=await s.page(a,"ack",{id:"running-work",error:{code:"CANCELLED",message:"Cancelled"}});
    assert.equal(cancelled.status,"cancelled");
    assert.equal(cancelled.page,a.page);
  });
  await t.test(adapter+" R01 available actions follow document mode, Compare side and picker state",async()=>{
    const ambiguous=await available();
    assert.equal(ambiguous.error.code,"PAGE_REQUIRED");
    assert.deepEqual(ambiguous.error.candidates.sort(),[a.page,b.page].sort());
    await s.page(a,"poll",{context:{mode:"AIG",pickerState:"closed"}});
    await s.page(b,"poll",{context:{mode:"Compare",pickerState:"open"}});
    const aigNames=names(await available("--page",a.page));
    for(const name of ["aig add","level open","module open","files browse"]) assert.ok(aigNames.includes(name));
    for(const name of ["timing open","timing show","golden load","files choose","files submit","compare sync-selection"])
      assert.ok(!aigNames.includes(name));
    assert.equal((await available("--page",a.page,"--side","B")).error.code,"INVALID_SIDE");
    const compareNames=names(await available("--page",b.page));
    assert.ok(!compareNames.includes("level open"));
    assert.ok(compareNames.includes("files choose"));
    assert.ok(compareNames.includes("compare sync-selection"));
    assert.ok(!compareNames.includes("files submit"));
    assert.ok(!compareNames.includes("svg export"));
    const sideNames=names(await available("--page",b.page,"--side","A"));
    for(const name of ["timing add","svg export","timing show"]) assert.ok(sideNames.includes(name));
    for(const name of ["aig add","module open","fs ls","compare sync-selection"]) assert.ok(!sideNames.includes(name));
    await s.page(b,"poll",{context:{mode:"Compare",pickerState:"selected"}});
    assert.ok(names(await available("--page",b.page)).includes("files submit"));
    await s.page(a,"poll",{context:{mode:"Single",pickerState:"closed"}});
    assert.ok(!names(await available("--page",a.page)).includes("level open"));
    const full=await s.admin("command",{argv:["commands","--page","missing"]});
    assert.equal(full.result.length,185);
    const logs=protocolLogs(dir, adapter);
    const files=(await readdir(logs)).filter(name=>name.endsWith(".error.jsonl"));
    const records=(await Promise.all(files.map(name=>readFile(join(logs,name),"utf8"))))
      .flatMap(data=>data.trim().split("\n").filter(Boolean).map(line=>JSON.parse(line)));
    const denied=records.filter(row=>row.details?.requestId==="catalogue-scope" && row.details.code==="INVALID_SIDE");
    assert.equal(denied.length,1);
    assert.equal(denied[0].details.page,a.page);
    assert.equal(denied[0].details.side,"B");
    assert.ok(denied[0].details.error.message);
  });
  await t.test(adapter+" R01 protocol versions, grammar and zero file reads before validation",async()=>{
    const sentinel=join(roots[0],"probe.v");
    await utimes(sentinel,0,1);
    const args=["aig","open",sentinel,sentinel];
    const version=await s.admin("command",{version:999,id:"bad-version",argv:["open",sentinel],page:a.page});
    assert.equal(version.error.code,"PROTOCOL_VERSION");
    assert.equal((await command("bad-args",...args)).error.code,"INVALID_ARGUMENT");
    assert.equal((await command("bad-level-paths","level","open",sentinel,sentinel)).error.code,"INVALID_ARGUMENT");
    assert.equal((await command("bad-level-side","level","open",sentinel,"--side","B")).error.code,"INVALID_SIDE");
    assert.equal((await command("bad-side-file","aig","add",sentinel,"--side","A")).error.code,"INVALID_SIDE");
    assert.equal((await command("bad-side-module","module","open","top","--side","B")).error.code,"INVALID_SIDE");
    assert.equal((await command("bad-side-catalogue","commands","--side","B")).error.code,"INVALID_SIDE");
    assert.equal((await poll()).job,undefined);
    assert.equal((await stat(sentinel)).atimeMs,0);
    await readFile(sentinel);
    assert.ok((await stat(sentinel)).atimeMs>0,"fixture filesystem must record a real read");
    const rows=(await command("catalogue","commands")).result;
    assert.equal(new Set(rows.map(row=>row.name)).size,185);
    assert.ok(rows.every(row=>row.syntax && row.capability && row.target && row.completion));
  });
  await t.test(adapter+" R03/R04 queue, cancellation at receive and commit gate, deduplication and unknown outcome",async()=>{
    assert.equal((await s.admin("command",{argv:["module","list"]})).error.code,"PAGE_REQUIRED");
    assert.equal((await command("before-delivery","module","list")).status,"queued");
    await receipt("before-delivery","queued");
    await job("cancel","before-delivery");
    assert.equal((await poll()).job,undefined);
    await command("before-grant","module","list");
    assert.equal((await poll()).job.id,"before-grant");
    await receipt("before-grant","delivered");
    await job("cancel","before-grant");
    assert.equal((await grant("before-grant")).granted,false);
    await receipt("before-grant","cancelled");
    await command("once","module","list");
    assert.equal((await poll()).job.id,"once");
    assert.equal((await grant("once")).granted,true);
    await receipt("once","executing");
    const committed=await ack("once",{modules:["top"]});
    assert.equal(committed.status,"committed");
    assert.deepEqual((await command("once","module","list")).result,committed.result);
    assert.equal((await poll()).job,undefined);
    assert.equal((await command("once","module","open","top")).error.code,"REQUEST_CONFLICT");
    assert.equal((await s.page(b,"status",{id:"once"})).error.code,"ACCESS_DENIED");
    // Lost acknowledgement after the commit gate: the original request cannot be replayed on b.
    await s.page(b,"context-update",{context:{documentVersion:70}});
    await s.admin("command",{id:"lost",argv:["module","list"],page:b.page});
    await s.page(b,"poll"); await s.page(b,"grant",{id:"lost"});
    await s.page(b,"context-update",{context:{documentVersion:71}});
    await s.page(b,"leave");
    await receipt("lost","unknown");
    assert.equal((await s.admin("status",{id:"lost"})).documentVersion,70,"Disconnect preserves the execution scope");
    assert.equal((await poll()).job,undefined);
  });
  await t.test(adapter+" R04 retries of page reservations and renames preserve the original receipt",async()=>{
    const mutate=(id,...words)=>command("transport-"+id,...words,"--request-id",id);
    const reserve=()=>mutate("reserved-page","page","new","--name","engineering");
    const [first,retried]=await Promise.all([reserve(),reserve()]);
    assert.equal(first.status,"committed");
    assert.equal(first.requestId,"reserved-page");
    assert.deepEqual(retried,first);
    assert.deepEqual(await job("status","reserved-page"),first);
    assert.equal((await mutate("reserved-page","page","new")).error.code,"REQUEST_CONFLICT");

    await command("initial-label","page","rename",a.page,"before");
    const rename=()=>mutate("rename-page","page","rename","before","after");
    const renamed=await rename();
    assert.equal(renamed.result.name,"after");
    assert.deepEqual(await rename(),renamed);
    assert.equal((await mutate("rename-page","page","rename",a.page,"unused")).error.code,"REQUEST_CONFLICT");
    const collision=()=>mutate("duplicate-name","page","new","--name","after");
    const rejected=await collision();
    assert.equal(rejected.error.code,"NAME_CONFLICT");
    assert.equal(rejected.requestId,"duplicate-name");
    await command("free-label","page","rename",a.page,"now-free");
    assert.deepEqual(await collision(),rejected);
    assert.deepEqual(await job("status","duplicate-name"),rejected);
    assert.deepEqual(await rename(),renamed);
    assert.equal((await command("current-label","page","info",a.page)).result.name,"now-free");

    const logs=protocolLogs(dir, adapter);
    const errorFiles=(await readdir(logs)).filter(name=>name.endsWith(".error.jsonl"));
    const entries=(await Promise.all(errorFiles.map(name=>readFile(join(logs,name),"utf8"))))
      .flatMap(data=>data.trim().split("\n").filter(Boolean).map(line=>JSON.parse(line)))
      .filter(row=>row.details?.requestId==="duplicate-name");
    assert.equal(entries.length,1);
    assert.equal(entries[0].details.operation,"page new");
    assert.equal(entries[0].details.code,"NAME_CONFLICT");
    assert.ok(entries[0].details.error.message);
  });
  await t.test(adapter+" R11 root navigation, pagination, directory-local prefix completion and page-bound access",async()=>{
    assert.deepEqual((await command("roots","fs","roots")).result,roots);
    const first=await s.page(a,"list",{path:roots[1],filter:"sample",number:1});
    const last=await s.page(a,"list",{path:roots[1],filter:"sample",number:2});
    assert.equal(first.total,103);assert.equal(first.entries.length,100);assert.equal(last.entries.length,3);
    assert.equal(new Set([...first.entries,...last.entries].map(f=>f.name)).size,103);
    const child=await s.page(a,"list",{path:join(roots[1],"child")});
    const parent=await s.page(a,"list",{path:join(child.path,"..")});
    assert.equal(parent.path,roots[1]);
    const nested=join(roots[1],"child");
    await utimes(nested,0,1);
    const complete=(await command("complete","fs","complete",join(roots[1],"prefix-"))).result;
    assert.equal(complete.path,roots[1]);
    assert.deepEqual(complete.entries.map(f=>f.name),["prefix-top.v"]);
    assert.equal((await stat(nested)).atimeMs,0,"completion enumerates the current level");
    const outside=await s.page(a,"list",{path:dir});assert.equal(outside.error.code,"ACCESS_DENIED");
    const id = "unavailable-picker-fixture";
    const missingPicker = await s.page(a, "picker-files", {id});
    assert.ok(missingPicker.error.code);
    const logs = protocolLogs(dir, adapter);
    const errors = (await Promise.all((await readdir(logs)).filter(name => name.endsWith(".error.jsonl"))
      .map(name => readFile(join(logs,name),"utf8")))).flatMap(lines =>
        lines.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)));
    const records = errors.filter(item => item.event === "workbench.files_failed" && item.details?.requestId === id);
    assert.equal(records.length, 1);
    assert.equal(records[0].details.operation, "picker-files");
    assert.equal(records[0].details.code, missingPicker.error.code);
    assert.ok(records[0].details.error.message);
    const root=await s.page(a,"list",{path:roots[0]});
    const unreadable=root.entries.find(f=>f.name==="unreadable.v");
    assert.ok(unreadable?.handle);
    const denied=await s.page(a,"import",{argv:["design","open",unreadable.handle]});
    assert.equal(denied.status,"failed");assert.equal(denied.error.code,"EACCES");
    assert.ok(!JSON.stringify(denied).includes("unreadable-private-marker"));
    assert.ok(!root.entries.some(f=>join(roots[0],f.name)===s.stateFile));
    const handle=root.entries.find(f=>f.name==="probe.v")?.handle;
    assert.match(handle,/^ngb-file:/);
    const other=await s.register();
    const foreign=await s.page(other,"import",{argv:["design","open",handle]});
    assert.equal(foreign.error.code,"ACCESS_DENIED");
    assert.ok(!JSON.stringify(foreign).includes("probe-private-marker"));
    await s.page(other,"leave");
  });
  await t.test(adapter+" outdated pages cannot request file data or trigger server reads",async scope=>{
    const path=join(roots[0],"probe.v");
    await utimes(path,0,1);
    for(const capabilities of [{},{libertyIr:1,netlistIr:1,attachmentIr:1},{fileIr:true}]) {
      const page=await s.register(capabilities);
      scope.after(()=>s.page(page,"leave"));
      const failure=await s.admin("command",{page:page.page,argv:["files","import",path]});
      assert.equal(failure.error?.code,"UNAVAILABLE");
      assert.ok(!(await s.page(page,"poll")).job);
      assert.equal((await s.page(page,"import",{argv:["design","open",path]})).error?.code,"UNAVAILABLE");
      for (const op of ["inputs","input-ir","picker-files","restore-open","restore-ir","restore-close"]) {
        const denied=await s.page(page,op,{id:"no-grant"});
        assert.equal(denied.error?.code,"UNAVAILABLE");
      }
    }
    assert.equal((await stat(path)).atimeMs,0);
  });
  await t.test(adapter+" renewed page can restore the original IR kinds without sharing file grants",async scope=>{
    const page=await s.register(), peer=await s.register();
    scope.after(async()=>{ await s.page(page,"leave"); await s.page(peer,"leave"); });
    const sources=[
      ["netlist","chip.v","module top; endmodule"],
      ["aig","cut.blif",".model cut\n.inputs a b\n.outputs y\n.names a b y\n11 1\n.end\n"],
      ["level","cut.level","ci,newCiLv\na,2\n"],
      ["auto","auto.csv","ci,newCiLv\nb,3\n"]
    ];
    const paths=await Promise.all(sources.map(async ([,name,text])=>{
      const path=join(roots[0],adapter+"-"+name);
      await writeFile(path,text);
      return path;
    }));
    const id="mixed-restore";
    const receipt=await s.admin("command",{id,page:page.page,argv:["files","import",...paths]});
    assert.equal(receipt.status,"queued");
    assert.deepEqual((await s.page(page,"poll")).job.args,[]);
    const {files}=await s.page(page,"inputs",{id});
    assert.deepEqual(files.map(f=>f.source.kind),sources.map(([kind])=>kind));
    assert.ok(!JSON.stringify(files).includes(dir));
    await s.page(page,"grant",{id});
    const fingerprints=[];
    for(const {source} of files) {
      const {serverRef}=source;
      assert.ok(serverRef && serverRef!==source.id);
      for (const owner of [page,peer])
        assert.equal((await s.page(owner,"restore-open",{serverRef})).error?.code,"ACCESS_DENIED");
      const {model}=await readInput(s,page,id,source);
      if (source.kind==="auto") assert.equal(model.kind,"level");
      const identity=(source.kind==="auto" ? model.model : model).identity;
      assert.ok(identity.fingerprint);
      fingerprints.push(identity.fingerprint);
    }
    await s.page(page,"ack",{id,result:{}});
    const renewed=await s.register({fileIr:1,page:page.page,resume:page.resume,reload:true});
    scope.after(()=>s.page(renewed,"leave"));
    assert.equal(renewed.page,page.page);
    assert.ok(renewed.connection!==page.connection);
    for (const [index,{source}] of files.entries()) {
      const {serverRef}=source;
      const open=identity=>s.page(identity,"restore-open",{serverRef});
      assert.equal((await open(page)).error?.code,"PAGE_UNAVAILABLE");
      const restored=(await open(renewed)).file.source;
      assert.notEqual(restored.id,source.id);
      assert.deepEqual(restored,{...source,id:restored.id});
      const ticket={id:serverRef,inputId:restored.id};
      assert.equal((await s.page(peer,"restore-ir",{...ticket,index:0})).error?.code,"ACCESS_DENIED");
      const {model}=await readInput(s,renewed,serverRef,restored,"restore-ir");
      assert.equal((source.kind==="auto" ? model.model : model).identity.fingerprint,fingerprints[index]);
      assert.deepEqual(await s.page(renewed,"restore-close",ticket),{});
      assert.equal((await s.page(renewed,"restore-ir",{...ticket,index:0})).error?.code,"ACCESS_DENIED");
    }
    await writeFile(paths[0],"module changed; endmodule");
    const changed=await s.page(renewed,"restore-open",{serverRef:files[0].source.serverRef});
    assert.equal(changed.error?.code,"FILE_CHANGED");
  });
  await t.test(adapter+" IR inputs stay bounded, pinned and owned by the executing job",async scope=>{
    const policy=JSON.parse(await readFile(join(project,"src/contracts/workbench_commands.json"),"utf8")).inputTransfer;
    const page=await s.register(), foreign=await s.register();
    scope.after(async()=>{ await s.page(page,"leave"); await s.page(foreign,"leave"); });
    await s.page(page,"poll",{context:{mode:"Single",documentId:"streamed-library",documentVersion:1}});
    const path=join(roots[0],adapter+"-stream.lib");
    async function prepare(id,argv=["liberty","load",path]) {
      assert.equal((await s.admin("command",{id,page:page.page,argv,cwd:roots[0]})).status,"queued");
      const {job}=await s.page(page,"poll");
      assert.equal(job.id,id);
      assert.deepEqual(job.args,[]);
      assert.ok(!Object.hasOwn(job.opts,"text"));
      const {files}=await s.page(page,"inputs",{id});
      assert.equal(files.length,1);
      assert.deepEqual(Object.keys(files[0]).sort(),["name","source"]);
      const {source}=files[0];
      assert.deepEqual(Object.keys(source).sort(),["compressed","id","kind","size","version"]);
      assert.equal(source.kind,"liberty");
      assert.equal(source.version,1);
      assert.equal(typeof source.id,"string");
      return source;
    }
    // Exercise 64-bit metadata without parsing a 4 GiB sparse test file.
    const input=await open(path,"w"), size=2**32+17;
    try { await input.truncate(size); } finally { await input.close(); }
    assert.equal((await prepare("stream-wide")).size,size);
    assert.equal((await s.admin("command",{argv:["job","cancel","stream-wide"]})).status,"cancelled");
    const cells=Array.from({length:500},(_,i)=>"cell(C"+i+"){pin(X){direction:input;}}");
    await writeFile(path,"/* probe-private-marker */ library(test){"+cells.join("")+"}");
    const id="stream-pinned", source=await prepare(id);
    assert.equal(source.size,(await stat(path)).size);
    const pull=(index,identity=page,inputId=source.id,jobId=id)=>inputFrame(s,identity,jobId,inputId,index);
    assert.equal((await pull(0)).error.code,"INVALID_STATE");
    await s.page(page,"grant",{id});
    const legacy=await s.page(page,"input-chunk",{id,inputId:source.id,offset:0});
    assert.equal(legacy.error?.code,"INVALID_STATE");
    assert.ok(!legacy.data && !legacy.frame);
    assert.equal((await pull(0,foreign)).error.code,"ACCESS_DENIED");
    assert.equal((await pull(0,page,"unknown-token")).error.code,"ACCESS_DENIED");
    for (const index of [-1,0.5,"0",1,null])
      assert.equal((await pull(index)).error.code,"INVALID_ARGUMENT");
    const {model,frames}=await readInput(s,page,id,source);
    assert.ok(frames>1);
    assert.equal(Object.keys(model.cells).length,cells.length);
    assert.ok(model.cells.C499 && !JSON.stringify(model).includes("probe-private-marker"));
    assert.equal((await pull(frames)).error.code,"INVALID_ARGUMENT");
    await s.page(page,"ack",{id,result:{loaded:true}});
    assert.equal((await pull(0)).error.code,"INVALID_STATE");
    const second=await prepare("stream-other");
    await s.page(page,"grant",{id:"stream-other"});
    assert.equal((await pull(0,page,source.id,"stream-other")).error.code,"ACCESS_DENIED");
    assert.notEqual(second.id,source.id);
    await s.page(page,"ack",{id:"stream-other",error:{code:"CANCELLED",message:"Cancelled"}});
    assert.equal((await pull(0,page,second.id,"stream-other")).error.code,"INVALID_STATE");

    const compressed=gzipSync("library(small) { cell(A){pin(X){direction:input;}} }");
    const gzipPath=join(roots[0],adapter+"-small.LIB.GZ");
    await writeFile(gzipPath,compressed);
    const zipped=await prepare("stream-gzip",["files","import",gzipPath]);
    assert.equal(zipped.compressed,true);
    assert.equal(zipped.size,compressed.length);
    await s.page(page,"grant",{id:"stream-gzip"});
    assert.ok((await readInput(s,page,"stream-gzip",zipped)).model.cells.A);
    await s.page(page,"ack",{id:"stream-gzip",result:{loaded:true}});

    const pickerId="stream-picker";
    await s.admin("command",{id:pickerId,page:page.page,argv:["files","submit"]});
    assert.equal((await s.page(page,"poll")).job.id,pickerId);
    await s.page(page,"grant",{id:pickerId});
    const choose=()=>s.page(page,"picker-files",{id:pickerId,argv:["files","import",gzipPath]});
    const previous=(await choose()).files[0].source;
    const replacement=(await choose()).files[0].source;
    assert.equal((await pull(0,page,previous.id,pickerId)).error.code,"ACCESS_DENIED");
    assert.ok((await readInput(s,page,pickerId,replacement)).model.cells.A);
    await s.page(page,"ack",{id:pickerId,result:{loaded:true}});

    const badId="parse-liberty-failure", badPath=join(roots[0],adapter+"-bad.lib");
    await writeFile(badPath,'library(t){cell(C){pin(Y){direction:output\nfunction:"A";}}}');
    const bad=await prepare(badId,["liberty","load",badPath]);
    await s.page(page,"grant",{id:badId});
    const rejected=await pull(0,page,bad.id,badId);
    assert.equal(rejected.error?.code,"liberty.syntax-error");
    assert.ok(rejected.error.inputDiagnostic?.stack && !rejected.frame);
    assert.equal((await pull(0,page,bad.id,badId)).error?.code,"ACCESS_DENIED");
    await s.page(page,"ack",{id:badId,error:{code:rejected.error.code,message:"Parser failed"}});

    const changedId="stream-changed", changed=await prepare(changedId);
    await s.page(page,"grant",{id:changedId});
    const modifying=await open(path,"r+");
    try { await modifying.write(Buffer.from("!"),0,1,1); } finally { await modifying.close(); }
    assert.equal((await pull(0,page,changed.id,changedId)).error.code,"FILE_CHANGED");
    assert.equal((await pull(0,page,changed.id,changedId)).error.code,"ACCESS_DENIED");
    assert.equal((await s.admin("status",{id:changedId})).status,"executing");
    assert.equal((await s.page(page,"ack",{id:changedId,error:{code:"FILE_CHANGED",message:"Input changed"}})).status,"failed");
    const logs=protocolLogs(dir, adapter);
    const records=(await Promise.all((await readdir(logs)).filter(name=>name.endsWith(".error.jsonl"))
      .map(name=>readFile(join(logs,name),"utf8")))).flatMap(text=>text.trim().split("\n").filter(Boolean).map(line=>JSON.parse(line)))
      .filter(row=>row.details?.requestId===changedId && row.details?.code==="FILE_CHANGED");
    assert.equal(records.length,1,"one owning diagnostic for a changed streamed source");
    assert.equal(records[0].details.operation,"input-ir");
    assert.equal(records[0].details.page,page.page);
    assert.equal(records[0].details.documentId,"streamed-library");
    assert.equal(records[0].details.code,"FILE_CHANGED");
    assert.ok(records[0].details.error.message);

    const mixedId="stream-mixed-failure";
    await s.admin("command",{id:mixedId,page:page.page,argv:["files","import",gzipPath,join(roots[0],"probe.v")]});
    assert.equal((await s.page(page,"poll")).job.id,mixedId);
    const mixed=(await s.page(page,"inputs",{id:mixedId})).files;
    assert.equal(mixed[1].source.kind,"netlist");
    assert.ok(!JSON.stringify(mixed).includes("probe-private-marker"));
    await s.page(page,"grant",{id:mixedId});
    await writeFile(gzipPath,gzipSync("library(changed) {}"));
    assert.equal((await pull(0,page,mixed[0].source.id,mixedId)).error.code,"FILE_CHANGED");
    assert.equal((await s.admin("status",{id:mixedId})).status,"executing");
    const sibling=await readInput(s,page,mixedId,mixed[1].source);
    assert.equal(sibling.model.parsed.modules[0].name,"probe");
    assert.ok(!JSON.stringify(sibling.model).includes("probe-private-marker"));
    const partial={partial:true,files:[{name:mixed[0].name,status:"failed"},{name:mixed[1].name,status:"committed"}]};
    const mixedReceipt=await s.page(page,"ack",{id:mixedId,result:partial});
    assert.equal(mixedReceipt.status,"partial");
    assert.deepEqual(mixedReceipt.result,partial);

    const departed=await prepare("stream-departed");
    await s.page(page,"grant",{id:"stream-departed"});
    await s.page(page,"leave");
    assert.equal((await pull(0,page,departed.id,"stream-departed")).error.code,"PAGE_UNAVAILABLE");
    const tooLarge=await open(path,"r+");
    try { await tooLarge.truncate(policy.maxBytes+1); } finally { await tooLarge.close(); }
    const excess=await s.admin("command",{id:"stream-too-large",page:foreign.page,argv:["liberty","load",path]});
    assert.equal(excess.error.code,"FILE_LIMIT");
    const ordinary=join(roots[0],adapter+"-oversize.sv");
    const large=await open(ordinary,"w");
    try { await large.truncate(16*1024*1024+1); } finally { await large.close(); }
    const plain=await s.admin("command",{id:"stream-ordinary-limit",page:foreign.page,argv:["design","open",ordinary]});
    assert.equal(plain.error.code,"FILE_LIMIT","ordinary files must keep their small-text limit");
  });
  await t.test(adapter+" R13 kernel-injected partial SVG write preserves the previous output and removes temporary file",async()=>{
    const path=join(dir,adapter+".svg");
    const old=Buffer.from("<svg><title>original</title></svg>");
    await writeFile(path,old);
    await command("large-export","svg","export",path,"--overwrite");
    assert.equal((await poll()).job.id,"large-export");
    assert.equal((await grant("large-export")).granted,true);
    const failed=await ack("large-export",{text:"<svg>"+("x".repeat(cap*2))+"</svg>"});
    assert.equal(failed.status,"failed");assert.ok(failed.error?.code);
    assert.deepEqual(await readFile(path),old);
    assert.ok(!(await readdir(dir)).some(p=>p.startsWith(".ngb-export-")));
    await command("retry-export","svg","export",path,"--overwrite");
    assert.equal((await poll()).job.id,"retry-export");
    await grant("retry-export");
    const fresh="<svg><title>new</title></svg>";
    const r=await ack("retry-export",{text:fresh});assert.equal(r.status,"committed");
    assert.equal(await readFile(path,"utf8"),fresh);
  });
  await t.test(adapter+" R13 explicit output named download writes a server file",async()=>{
    const cwd=join(dir,adapter+"-export");
    await mkdir(cwd);
    const output=join(cwd,"download");
    const submit=id=>s.admin("command",{id,page:a.page,cwd,argv:["svg","export","--out","download"]});
    const svg="<svg><title>download</title></svg>";
    for(const id of ["named-download","existing-download"]){
      assert.equal((await submit(id)).status,"queued");
      assert.equal((await poll()).job.opts.out,"download");
      await grant(id);
      const reply=await ack(id,{text:svg});
      if(id==="named-download") {
        assert.equal(reply.status,"committed");
        assert.deepEqual(reply.result,{path:output,bytes:Buffer.byteLength(svg)});
      } else {
        assert.equal(reply.status,"failed");
        assert.equal(reply.error.code,"EEXIST");
      }
      assert.equal(await readFile(output,"utf8"),svg);
    }
  });
  await s.page(a,"leave");
}

test("Linux workbench launcher protocol",{timeout:120000},async t=>{
  const adapters=(process.env.NGB_PROTOCOL_ADAPTERS||"npm,elf,python").split(",");
  assert.equal(process.platform,"linux","run on the SSH server");
  const dir=await mkdtemp(join(tmpdir(),"ngb-protocol-"));
  const roots=[join(dir,"input"),join(dir,"second")];
  const running=[];
  try{
    await Promise.all([...roots,join(dir,"deploy")].map(p=>mkdir(p)));
    if (adapters.includes("elf")) {
      await copyFile(binary,join(dir,"deploy/ngb"));await chmod(join(dir,"deploy/ngb"),0o700);
    }
    if (adapters.includes("python")) await t.test("Python picker cancellation suppresses file and transport errors",
      () => run(python,[join(project,"tests/e2e/workbench_picker_disconnect.py")]));
    await writeFile(join(roots[0],"probe.v"),"// probe-private-marker\nmodule probe; endmodule");
    await writeFile(join(roots[0],"unreadable.v"),"unreadable-private-marker",{mode:0});
    await mkdir(join(roots[1],"child"));
    await writeFile(join(roots[1],"child","prefix-hidden.v"),"");
    for(const name of ["prefix-top.v","ignore-prefix-embedded.v"])await writeFile(join(roots[1],name),"");
    await Promise.all(Array.from({length:103},(_,i)=>writeFile(join(roots[1],"sample"+String(i).padStart(3,"0")),"")));
    for(const adapter of adapters) running.push(await start(adapter,dir,roots));
    for(const [index,adapter] of adapters.entries()) await check(adapter,running[index],dir,roots,t);
    for(const adapter of adapters){
      await t.test(adapter+" default browsing leaves startup cwd and preserves permission failures",async()=>{
        const cwd=join(dir,"default-"+adapter), denied=join(dir,"denied-"+adapter);
        await mkdir(cwd);
        await mkdir(denied,{mode:0});
        await writeFile(join(cwd,"relative.v"),"module relative; endmodule");
        const session=await start(adapter,dir,[],false,cwd);
        try {
          const page=await session.register();
          const initial=await session.page(page,"list");
          assert.equal(initial.path,cwd);
          assert.deepEqual(initial.roots,["/"]);
          assert.equal((await session.page(page,"list",{path:join(cwd,"..")})).path,dir);
          const sibling=await session.page(page,"list",{path:roots[0]});
          assert.ok(sibling.entries.some(entry=>entry.name==="probe.v" && entry.handle));
          for (const [name,path,expected] of [["permissions",denied,"EACCES"],["private",session.stateFile,"ACCESS_DENIED"]]) {
            const id="default-browse-"+adapter+"-"+name;
            const failure=await session.page(page,"list",{id,path});
            assert.equal(failure.error.code,expected);
            const logDir=protocolLogs(dir, adapter);
            const logs=(await readdir(logDir)).filter(name=>name.endsWith(".error.jsonl"));
            const entries=(await Promise.all(logs.map(file=>readFile(join(logDir,file),"utf8"))))
              .flatMap(text=>text.trim().split("\n").filter(Boolean).map(line=>JSON.parse(line)));
            const records=entries.filter(entry=>entry.details?.requestId===id);
            assert.equal(records.length,1);
            assert.equal(records[0].details.operation,"list");
            assert.equal(records[0].details.code,expected);
            assert.equal(records[0].details.page,page.page);
            assert.ok(records[0].details.error.message);
          }
          assert.equal((await session.page(page,"list",{path:roots[0]})).path,roots[0]);
          const id="default-relative-"+adapter;
          await session.page(page,"import",{id,argv:["design","open","relative.v"]});
          const delivery=await session.page(page,"poll",{waitMs:3000});
          assert.equal(delivery.job?.id,id);
          const [file]=(await session.page(page,"inputs",{id})).files;
          assert.equal(file.name,"relative.v");
          assert.equal(file.source.kind,"netlist");
          assert.ok(!Object.hasOwn(file,"text"));
          await session.page(page,"grant",{id});
          const {model}=await readInput(session,page,id,file.source);
          assert.equal(model.parsed.modules[0].name,"relative");
          await session.page(page,"ack",{id,result:{}});
          await session.stop();
        } finally { await session.cleanup(); await chmod(denied,0o700); }
      });
      await t.test(adapter+" R02/R06 auto state identifies its own interactive service for status and stop",async()=>{
        const session=await start(adapter,dir,roots,true);
        try{
          assert.match((await session.status()).stdout,/status=running/);
          await session.stop();
        }finally{await session.cleanup();}
      });
    }
    await t.test("R02/R06 targeted stop releases state, control socket and port while sibling stays reachable",async()=>{
      await running[0].stop();
      for(const sibling of running.slice(1)) {
        assert.equal((await sibling.admin("command",{argv:["pages"]})).status,"committed");
        await sibling.stop();
      }
    });
  }finally{
    await Promise.all(running.map(s=>s.cleanup()));
    await rm(dir,{recursive:true,force:true});
  }
});
