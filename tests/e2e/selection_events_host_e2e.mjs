import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const project=fileURLToPath(new URL("../..",import.meta.url));
const event=(overrides={})=>({topic:"selection",side:null,documentRevision:3,
  objectRef:{kind:"net",localId:"net:a[7:4]",signalSpan:{msb:7,lsb:4}},occurrencePath:["u_child"],...overrides});

function jsonRequest(port, body, path="/__ngb/workbench", extraHeaders={}) {
  return new Promise((resolve,reject)=>{
    const text=body === undefined ? undefined : JSON.stringify(body);
    const req=request({hostname:"127.0.0.1",port,path,method:text===undefined?"GET":"POST",agent:false,
      headers:{origin:`http://127.0.0.1:${port}`,...(text!==undefined && {"content-type":"application/json","content-length":Buffer.byteLength(text)}),...extraHeaders}},res=>{
      const parts=[];
      res.on("data",part=>parts.push(part));
      res.on("error",reject);
      res.on("end",()=>{
        try { resolve({status:res.statusCode,data:JSON.parse(Buffer.concat(parts).toString("utf8"))}); }
        catch(error){reject(error);}
      });
    });
    req.on("error",reject);
    req.setTimeout(5000,()=>req.destroy(new Error("JSON request timeout: " + (body?.op || path))));
    req.end(text);
  });
}

function openStream(port, token, lastId, topics="selection") {
  return new Promise((resolve,reject)=>{
    const headers={authorization:"Bearer "+token};
    if(lastId!==undefined)headers["Last-Event-ID"]=String(lastId);
    const req=request({hostname:"127.0.0.1",port,path:"/api/workbench/events?topics="+topics,headers,agent:false},res=>{
      if(res.statusCode!==200){res.resume();reject(new Error("SSE status "+res.statusCode));return;}
      assert.equal(res.headers["transfer-encoding"],undefined,"Tcl reads close-delimited SSE without chunk framing");
      let buffer="",waiter;
      const queue=[];
      res.setEncoding("utf8");
      res.on("data",chunk=>{
        buffer+=chunk;
        let end;
        while((end=buffer.indexOf("\n\n"))>=0){
          const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);
          const data=/^data: (.*)$/m.exec(frame);
          if(!data)continue;
          const event=JSON.parse(data[1]);
          assert.equal(Number(/^id: (\d+)$/m.exec(frame)[1]),event.eventId);
          assert.equal(/^event: (.*)$/m.exec(frame)[1],event.type);
          if(waiter){const consume=waiter;waiter=null;consume(event);}else queue.push(event);
        }
      });
      res.on("error",()=>{});
      resolve({close(){req.destroy();res.destroy();},next(){
        if(queue.length)return Promise.resolve(queue.shift());
        return new Promise((yes,no)=>{
          const timer=setTimeout(()=>{waiter=null;no(new Error("SSE event timeout"));},2000);
          waiter=value=>{clearTimeout(timer);yes(value);};
        });
      },queue});
    });
    req.on("error",reject);req.end();
  });
}

function eventLogs(dir, adapter) {
  return process.env.NGB_RELEASE_AUDIT ? join(process.env.NGB_RELEASE_EVIDENCE, "logs-" + adapter) : join(dir, "logs");
}

async function start(adapter, dir) {
  const command=adapter==="node" ? [process.execPath,join(project,"tools/serve.mjs")] :
    adapter==="python" ? [process.env.PYTHON || (process.platform==="win32"?"python":"python3"),join(project,"tools/serve.py")] : [process.env.NGB_NATIVE_BINARY];
  const child=spawn(command[0],[...command.slice(1),"--port","0","--no-open","--no-interactive"],{
    cwd:project,env:{...process.env,NGB_LOG_DIR:eventLogs(dir, adapter)},stdio:["ignore","pipe","pipe"],windowsHide:true});
  const closed=new Promise(resolve=>child.once("close",resolve));
  let out="",error="";
  child.stdout.on("data",part=>out+=part);
  child.stderr.on("data",part=>error=(error+part).slice(-2000));
  child.on("error",cause=>{error=cause.message;});
  const deadline=Date.now()+10000;
  while(!out.includes("\n")&&child.exitCode===null&&Date.now()<deadline)await sleep(20);
  if(!out.includes("\n")){child.kill();throw new Error(adapter+" did not start: "+error);}
  const ready=JSON.parse(out.split("\n")[0]);
  const token=new URLSearchParams(new URL(ready.pairUrl).hash.slice(1)).get("ngb");
  return {ready,token,async stop(){child.kill();await closed;}};
}

for(const adapter of ["node","python",...(process.env.NGB_NATIVE_BINARY?["native"]:[])]) {
  test(adapter+" selection SSE authentication, scopes, 128-event replay and disconnect cleanup",{timeout:30000},async t=>{
    const dir=await mkdtemp(join(tmpdir(),"ngb-selection-host-"));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const host=await start(adapter,dir);
    t.after(()=>host.stop());
    const port=host.ready.port;
    const endpoint="/api/workbench/events?topics=selection";
    for(const authorization of [undefined,"Bearer wrong"]){
      const headers=authorization?{authorization}:{};
      const denied=await jsonRequest(port,undefined,endpoint,headers);
      assert.equal(denied.status,401);
    }
    const cross=await jsonRequest(port,undefined,endpoint,{authorization:"Bearer "+host.token,origin:"http://example.test"});
    assert.equal(cross.status,403);
    const joined=await jsonRequest(port,{version:1,op:"join",token:host.token});
    assert.equal(joined.status,200);
    const identity=joined.data;
    const send=(op,fields={})=>jsonRequest(port,{version:1,...identity,op,...fields});
    assert.equal((await send("events-status")).data.eventsSubscribed,false);
    const waiting=send("poll",{waitMs:5000,lane:"work"});
    const stream=await openStream(port,host.token);
    t.after(()=>stream.close());
    assert.equal((await waiting).data.eventsSubscribed,true);
    // The independently polled cancel lane must retain its own notification
    // version, even though no waiter existed when the subscriber connected.
    const gapStarted=Date.now();
    assert.equal((await send("poll",{waitMs:5000,lane:"cancel"})).data.eventsSubscribed,true);
    assert.ok(Date.now()-gapStarted<200,"subscription change survives a gap between polls");
    const started=Date.now();
    const sourceScope={documentId:"snapshot:B",designId:"real-host-id",sourceRevision:3,moduleName:"child",rootModuleName:"top",occurrencePath:["u_child"],
      reference:{canonicalId:"a",displayName:"a",escaped:false,kind:"net",moduleName:"child",occurrencePath:["u_child"],signalSpan:{signalId:"a",left:7,right:4}}};
    const receipt=await send("events-publish",{event:event({side:"B",sourceScope,
      objectRef:{documentId:"snapshot:B",unitId:"child",kind:"net",localId:"net:a[7:4]",occurrencePath:["u_child"]}})});
    const selected=await stream.next();
    assert.ok(Date.now()-started<200,"committed selection arrives within 200ms");
    assert.equal(selected.eventId,receipt.data.eventId);
    assert.equal(selected.pageId,identity.page);
    assert.equal(selected.side,"B");
    assert.equal(selected.documentRevision,3);
    assert.deepEqual(selected.occurrencePath,["u_child"]);
    assert.equal(selected.objectRef.localId,"net:a[7:4]");
    assert.deepEqual(selected.sourceScope,sourceScope);
    const rejected=await send("events-publish",{event:event({sourceScope:{...sourceScope,sourceRevision:2}})});
    assert.equal(rejected.status,400);
    const badReference=await send("events-publish",{event:event({side:"B",sourceScope:{...sourceScope,reference:{...sourceScope.reference,kind:"cell"}},
      objectRef:{documentId:"snapshot:B",unitId:"child",kind:"net",localId:"net:a[7:4]",occurrencePath:["u_child"]}})});
    assert.equal(badReference.status,400);
    assert.notEqual(selected.sessionId,host.token,"session identity never exposes bearer token");
    for(let i=0;i<130;i++)await send("events-publish",{event:event()});
    const replay=await openStream(port,host.token,0);
    t.after(()=>replay.close());
    const replayIds=[];
    for(let i=0;i<128;i++)replayIds.push((await replay.next()).eventId);
    assert.equal(replayIds[0],4);
    assert.equal(replayIds.at(-1),131);
    assert.equal(new Set(replayIds).size,128);
    const exact=await openStream(port,host.token,129);
    t.after(()=>exact.close());
    assert.deepEqual([(await exact.next()).eventId,(await exact.next()).eventId],[130,131]);
    const invalid=await send("events-publish",{event:event({objectRef:JSON.parse('{"constructor":{}}')})});
    assert.equal(invalid.status,400);
    assert.equal(invalid.data.error.code,"INVALID_ARGUMENT");
    stream.close();replay.close();exact.close();
    const deadline=Date.now()+4000;
    while((await send("events-status")).data.eventsSubscribed&&Date.now()<deadline)await sleep(100);
    assert.equal((await send("events-status")).data.eventsSubscribed,false);
    await host.stop();
    const names=await readdir(eventLogs(dir, adapter));
    const logs=(await Promise.all(names.filter(name=>name.endsWith(".jsonl")).map(name=>readFile(join(eventLogs(dir, adapter),name),"utf8")))).join("");
    assert.ok(!logs.includes(host.token),"terminal diagnostics omit pair credentials");
    assert.match(logs,/workbench\.events/);
    assert.match(logs,/INVALID_ARGUMENT/);
  });
}
