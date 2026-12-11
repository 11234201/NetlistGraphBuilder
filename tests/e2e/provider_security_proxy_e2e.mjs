import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const root=fileURLToPath(new URL("../..",import.meta.url));
const secret="ngb-upstream-secret-private";
const commands={node:[process.execPath,join(root,"tools/serve.mjs")],
  python:[process.env.NGB_PYTHON||(process.platform==="win32"?"python":"python3"),join(root,"tools/serve.py")],
  ...(process.env.NGB_NATIVE_BINARY&&{native:[process.env.NGB_NATIVE_BINARY]})};

async function launch(adapter,dir,args=[],fd=false) {
  const command=commands[adapter];
  const child=spawn(command[0],[...command.slice(1),"start","--no-open","--no-interactive","--port","0",...args],{
    cwd:root,env:{...process.env,NGB_LOG_DIR:join(dir,"logs"),...(fd?{}:{NGB_PROVIDER_TOKEN:secret})},
    stdio:["ignore","pipe","pipe",...(fd?["pipe"]:[])],windowsHide:true});
  const closed=new Promise(resolve=>child.once("close",resolve));
  let stdout="",stderr="";
  child.stdout.on("data",part=>stdout+=part);child.stderr.on("data",part=>stderr+=part);
  if(fd)child.stdio[3].end(secret+"\n");
  child.once("error",error=>{stderr+=error.message;});
  const until=Date.now()+10000;
  while(!stdout.includes("\n")&&child.exitCode===null&&Date.now()<until)await sleep(20);
  const ready=stdout.includes("\n")?JSON.parse(stdout.split("\n")[0]):null;
  return {child,ready,closed,stdout:()=>stdout,stderr:()=>stderr,async stop(){child.kill();await closed;}};
}
function call(port,path,token,body,origin) {
  return new Promise((resolve,reject)=>{
    const req=request({hostname:"127.0.0.1",port,path,method:body===undefined?"GET":"POST",agent:false,
      headers:{authorization:"Bearer "+token,origin:origin||`http://127.0.0.1:${port}`,
        ...(body!==undefined&&{"content-type":"application/json","content-length":Buffer.byteLength(body)})}},res=>{
      const parts=[];res.on("data",part=>parts.push(part));res.on("error",reject);
      res.on("end",()=>resolve({status:res.statusCode,text:Buffer.concat(parts).toString("utf8")}));
    });req.setTimeout(20000,()=>req.destroy(new Error("Provider proxy request timed out")));req.on("error",reject);req.end(body);
  });
}

for(const adapter of Object.keys(commands))test(adapter+" provider credentials, transparent fixed-endpoint proxy and failure isolation",{timeout:40000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"ngb-provider-security-"));
  const calls=[];let mode="normal",cancelled=0;
  const upstream=createServer((req,res)=>{
    calls.push({path:req.url,authorization:req.headers.authorization});req.resume();
    const requestMode=mode;
    res.on("close",()=>{if(["slow","slow-body"].includes(requestMode))cancelled++;});
    if(mode==="normal")res.end(req.url==="/events"?"event: revision.changed\ndata: {}\n\n":'{"jsonrpc":"2.0","id":1,"result":{"opaque":true}}');
    if(mode==="error"){res.writeHead(500);res.end(secret);}
    if(mode==="redirect"){res.writeHead(302,{location:"http://example.test/"});res.end(secret);}
    if(mode==="oversize"){res.writeHead(200,{"content-length":32*1024*1024+1});res.end("bounded");}
    if(mode==="truncated"){res.writeHead(200,{"content-length":100,connection:"close"});res.end("{}");}
    if(mode==="slow-body"){res.writeHead(200,{connection:"close"});res.write("{");}
  });upstream.listen(0,"127.0.0.1");await once(upstream,"listening");
  t.after(()=>{upstream.closeAllConnections();upstream.close();});
  const url=`http://127.0.0.1:${upstream.address().port}`;
  try{
    for(const args of [["--provider","http://example.test:1234"],["--provider-token="+secret]]){
      const invalid=await launch(adapter,dir,args);await invalid.closed;
      assert.equal(invalid.ready,null);assert.notEqual(invalid.child.exitCode,0);
      assert.ok(!invalid.stderr().includes(secret),"invalid CLI errors omit credentials");
    }
    for(const fd of [false,true]){
      const host=await launch(adapter,dir,["--provider",url,...(fd?["--provider-token-fd","3"]:[])],fd);
      try{
        assert.ok(host.ready,host.stderr());
        assert.equal(new URL(host.ready.url).searchParams.get("provider"),"1");
        const token=new URLSearchParams(new URL(host.ready.pairUrl).hash.slice(1)).get("ngb");
        const port=host.ready.port;
        const state=await readFile(host.ready.stateFile,"utf8");
        assert.ok(!host.stdout().includes(secret)&&!state.includes(secret));
        if(process.platform==="linux"){
          const argv=await readFile(`/proc/${host.child.pid}/cmdline`,"utf8");
          assert.ok(!argv.includes(secret),"provider token absent from process argv");
        }
        const config=await call(port,"/api/provider/config",token);
        assert.equal(config.status,200);assert.deepEqual(JSON.parse(config.text),{enabled:true,protocol:"ngb-provider/1.0"});
        assert.ok(!config.text.includes(url)&&!config.text.includes(secret));
        assert.equal((await call(port,"/api/provider/rpc","wrong","{}")).status,401);
        assert.equal((await call(port,"/api/provider/rpc",token,"{}","http://example.test")).status,403);
        const payload='{"jsonrpc":"2.0","id":1,"method":"opaque DTO"}';
        const response=await call(port,"/api/provider/rpc",token,payload);
        assert.equal(response.status,200);assert.equal(JSON.parse(response.text).result.opaque,true);
        assert.equal((await call(port,"/api/provider/events",token)).status,200);
        assert.ok(calls.every(row=>["/rpc","/events"].includes(row.path)&&row.authorization==="Bearer "+secret));
        for(const [failure,status] of [["error",502],["redirect",502],["oversize",413],["truncated",502]]){
          mode=failure;const response=await call(port,"/api/provider/rpc",token,"{}");
          assert.equal(response.status,status);assert.ok(!response.text.includes(secret));
        }
        for(const slowMode of ["slow","slow-body"]){
        mode=slowMode;const baseline=cancelled;
        const req=request({hostname:"127.0.0.1",port,path:"/api/provider/rpc",method:"POST",agent:false,
          headers:{authorization:"Bearer "+token,"content-type":"application/json","content-length":2}},()=>{});
        req.on("error",()=>{});req.end("{}");await sleep(100);req.destroy();
        const until=Date.now()+2000;while(cancelled===baseline&&Date.now()<until)await sleep(20);
        assert.ok(cancelled>baseline,"browser cancellation closes upstream request promptly: "+slowMode);
        }
        if(!fd){
          mode="slow";
          const timeout=await call(port,"/api/provider/rpc",token,"{}");
          assert.equal(timeout.status,504);assert.equal(JSON.parse(timeout.text).error.code,"provider.timeout");
        }
        mode="normal";
        assert.equal((await call(port,"/api/provider/rpc",token,"{}")).status,200,"failure leaves service usable");
      }finally{await host.stop();}
    }
    const names=await readdir(join(dir,"logs"));
    const logs=(await Promise.all(names.filter(name=>name.endsWith(".jsonl")).map(name=>readFile(join(dir,"logs",name),"utf8")))).join("");
    assert.ok(!logs.includes(secret),"terminal JSONL never includes upstream credentials or error response body");
    assert.match(logs,/provider\.request/);assert.match(logs,/provider\.timeout/);
  }finally{await rm(dir,{recursive:true,force:true});}
});
