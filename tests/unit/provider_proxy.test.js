import assert from "node:assert/strict";
import test from "node:test";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { openSync, readSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { parseProviderEndpoint, readProviderToken, createProviderProxy } from "../../tools/provider_proxy.mjs";

const providerToken="upstream-test-private",browserToken="paired-browser";
test("provider URLs require canonical literal loopback, explicit bounded port and no URI extras",()=>{
  assert.deepEqual(parseProviderEndpoint("http://127.0.0.1:1234"),{hostname:"127.0.0.1",port:1234});
  assert.deepEqual(parseProviderEndpoint("http://[::1]:65535"),{hostname:"::1",port:65535});
  for(const url of ["http://localhost:80","http://example.test:80","http://127.1:80","http://2130706433:80","http://127.0.0.1",
    "http://127.0.0.1:0","http://127.0.0.1:65536","http://127.0.0.1:01","https://127.0.0.1:80","http://127.0.0.1:80/",
    "http://127.0.0.1:80/rpc","http://127.0.0.1:80?token=private","http://127.0.0.1:80#private","http://private@127.0.0.1:80"])
    assert.throws(()=>parseProviderEndpoint(url),error=>error.code==="provider.invalid-endpoint"&&!error.message.includes(url));
});

test("provider tokens use a consumed descriptor or environment and never survive inherited environment",async t=>{
  const env={NGB_PROVIDER_TOKEN:providerToken};
  assert.equal(readProviderToken({env}),providerToken);assert.deepEqual(env,{});
  const dir=await mkdtemp(join(tmpdir(),"ngb-provider-token-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,"token");await writeFile(path,providerToken+"\n",{mode:0o600});
  const fd=openSync(path,"r"),fallback={NGB_PROVIDER_TOKEN:"unused"};
  assert.equal(readProviderToken({env:fallback,tokenFd:fd}),providerToken);assert.deepEqual(fallback,{});
  assert.throws(()=>readSync(fd,Buffer.alloc(1),0,1,null),{code:"EBADF"});
  for(const secret of [undefined,"","space token","\nprivate","é","x".repeat(4097)])
    assert.throws(()=>readProviderToken({env:{NGB_PROVIDER_TOKEN:secret}}),{code:"provider.invalid-token"});
  assert.throws(()=>readProviderToken({env:{},tokenFd:"-1"}),{code:"provider.invalid-token-fd"});
});

async function harness(t,handle,policy={}) {
  const logs=[],calls=[];
  const upstream=createServer((req,res)=>{calls.push({headers:req.headers,path:req.url,method:req.method});handle(req,res,calls.at(-1));});
  upstream.listen(0,"127.0.0.1");await once(upstream,"listening");
  const proxy=createProviderProxy({providerUrl:`http://127.0.0.1:${upstream.address().port}`,providerToken,browserToken,
    log:{error:(...args)=>logs.push(args)},...policy});
  const server=createServer((req,res)=>{void proxy.route(req,res).then(handled=>{if(!handled){res.writeHead(404);res.end();}});});
  server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(()=>{proxy.close();server.closeAllConnections();server.close();upstream.closeAllConnections();upstream.close();});
  function call({path="/api/provider/rpc",body="{}",token=browserToken,origin,method,lastId}={}) {
    return new Promise((resolve,reject)=>{
      const req=request({hostname:"127.0.0.1",port:server.address().port,path,method:method||(body===null?"GET":"POST"),agent:false,
        headers:{authorization:"Bearer "+token,origin:origin||`http://127.0.0.1:${server.address().port}`,
          ...(lastId!==undefined&&{"last-event-id":lastId}),
          ...(body!==null&&{"content-type":"application/json","content-length":Buffer.byteLength(body)})}},res=>{
        const parts=[];res.on("data",part=>parts.push(part));res.on("error",reject);
        res.on("end",()=>resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(parts).toString("utf8")}));
      });req.on("error",reject);req.end(body);
    });
  }
  return {call,calls,logs,server,proxy};
}

test("paired metadata and opaque RPC/SSE proxy isolate session/upstream credentials and strip URI/header inputs",async t=>{
  const h=await harness(t,(req,res,call)=>{
    const parts=[];req.on("data",part=>parts.push(part));req.on("end",()=>{
      call.body=Buffer.concat(parts).toString();
      res.setHeader("set-cookie","do-not-forward=private");
      res.end(req.url==="/events"?"event: revision.changed\ndata: {}\n\n":'{"jsonrpc":"2.0","id":1,"result":"opaque"}');
    });
  });
  const config=await h.call({path:"/api/provider/config",body:null});
  assert.deepEqual(JSON.parse(config.text),{enabled:true,protocol:"ngb-provider/1.0"});
  assert.ok(!config.text.includes(providerToken));assert.ok(!config.text.includes("127.0.0.1"));
  assert.equal((await h.call({token:"bad"})).status,401);
  assert.equal((await h.call({origin:"http://example.test"})).status,403);
  assert.equal((await h.call({path:"/api/provider/rpc?url=http://example.test"})).status,400);
  assert.equal(h.calls.length,0);
  const rpc=await h.call({body:'{"any":"unvalidated DTO"}'});
  assert.equal(rpc.status,200);assert.equal(JSON.parse(rpc.text).result,"opaque");
  assert.equal(rpc.headers["set-cookie"],undefined);
  assert.equal(h.calls[0].body,'{"any":"unvalidated DTO"}');
  assert.equal(h.calls[0].headers.authorization,"Bearer "+providerToken);
  assert.equal(h.calls[0].headers["accept-encoding"],"identity");
  for (const lastId of ["unsafe\tvalue", "-1", "1e3", "9007199254740992", ""])
    assert.equal((await h.call({path:"/api/provider/events",body:null,lastId})).status,400);
  const stream=await h.call({path:"/api/provider/events",body:null,lastId:"42"});
  assert.equal(stream.status,200);assert.match(stream.text,/revision.changed/);
  assert.equal(stream.headers["transfer-encoding"],undefined);
  assert.deepEqual(h.calls.map(item=>item.path),["/rpc","/events"]);
  assert.equal(h.calls[1].headers["last-event-id"],"42");
});

test("proxy rejects redirects and oversized requests/responses, records original transport failures without bodies",async t=>{
  let mode="redirect";
  const h=await harness(t,(req,res)=>{
    req.resume();
    if(mode==="redirect"){res.writeHead(302,{location:"http://example.test/"});res.end(providerToken);}
    else if(mode==="length"){res.writeHead(200,{"content-length":1000});res.end("x".repeat(1000));}
    else res.end("x".repeat(1000));
  },{maxBytes:64});
  assert.equal((await h.call()).status,502);assert.equal(h.calls.length,1);
  assert.equal((await h.call({body:"x".repeat(100)})).status,413);assert.equal(h.calls.length,1);
  for(mode of ["length","chunks"])assert.equal((await h.call()).status,413);
  assert.ok(h.logs.every(row=>row[1] instanceof Error&&row[2].operation==="provider.request"&&row[2].code));
  assert.ok(h.logs.every(row=>!row[1].message.includes(providerToken)));
});

test("proxy timeout and browser cancellation abort upstream work; cancellation emits no error",async t=>{
  let ended=0;
  const h=await harness(t,(req,res)=>{req.resume();res.on("close",()=>ended++);},{timeoutMs:50});
  const reply=await h.call();assert.equal(reply.status,504);
  assert.equal(JSON.parse(reply.text).error.code,"provider.timeout");
  assert.equal(h.logs[0][1].code,"provider.timeout");
  h.logs.length=0;
  const req=request({hostname:"127.0.0.1",port:h.server.address().port,path:"/api/provider/rpc",method:"POST",agent:false,
    headers:{authorization:"Bearer "+browserToken,"content-type":"application/json","content-length":2}},()=>{});
  req.on("error",()=>{});req.end("{}");
  const deadline=Date.now()+1000;
  while(h.calls.length<2&&Date.now()<deadline)await sleep(5);
  req.destroy();await sleep(80);
  assert.equal(ended,2);assert.equal(h.logs.length,0);
});

test("an incomplete browser upload has an absolute timeout and never reaches the provider",async t=>{
  const h=await harness(t,()=>assert.fail("Incomplete RPC must not reach provider"),{timeoutMs:40});
  const response=await new Promise((resolve,reject)=>{
    const req=request({hostname:"127.0.0.1",port:h.server.address().port,path:"/api/provider/rpc",method:"POST",agent:false,
      headers:{authorization:"Bearer "+browserToken,"content-type":"application/json","content-length":2}},res=>{
      const parts=[];res.on("data",part=>parts.push(part));res.on("end",()=>resolve({status:res.statusCode,text:Buffer.concat(parts).toString()}));
    });req.on("error",reject);req.write("{");
  });
  assert.equal(response.status,504);assert.equal(h.calls.length,0);
  assert.equal(JSON.parse(response.text).error.code,"provider.timeout");
});
