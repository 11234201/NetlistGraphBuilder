import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, open, rm, writeFile, utimes} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createWorkbenchFiles} from "../../tools/workbench_files.mjs";
import {createBroker, catalogue} from "../../tools/workbench_broker.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "ngb-input-stream-"));
  const privateFile = join(root, "private.lib");
  await writeFile(privateFile, "private");
  const files = await createWorkbenchFiles([root], path => path === privateFile);
  const logs = [], streams = [], opened = [];
  const tracked = {...files, async openSource(...args) {
    const source = await files.openSource(...args);
    const close = source.close;
    let closed = false;
    source.close = () => { closed = true; return close(); };
    streams.push(() => closed);
    opened.push(source);
    return source;
  }};
  const broker = createBroker({files:tracked, log:{error:(...args) => logs.push(args)}});
  t.after(async () => { broker.close(); await rm(root,{recursive:true,force:true}); });
  const page = await broker.handle({version:1,op:"join",token:broker.pair},false);
  const send = (op,fields={}) => broker.handle({version:1,...page,op,...fields},false);
  await send("poll",{context:{documentVersion:1,documentId:"library-test"}});
  async function load(name, action=["liberty","load"]) {
    const queued = await broker.handle({version:1,op:"command",page:page.page,cwd:root,argv:[...action,name]},true);
    if (queued.status !== "queued") return queued;
    const id = queued.requestId;
    await send("poll",{context:{documentVersion:1,documentId:"library-test"}});
    const {files:inputs} = await send("inputs",{id});
    return {id, inputs};
  }
  return {root,privateFile,files,broker,page,send,load,logs,streams,opened};
}

test("Liberty byte sources are job-scoped, bounded, retryable and do not widen ordinary input limits", async t => {
  const f = await fixture(t), size = 17 * 1024 * 1024 + 3;
  const path = join(f.root,"large.lib"), handle = await open(path,"w");
  await handle.truncate(size); await handle.write(Buffer.from([0xf0,0x9f,0x98,0x80]),0,4,1048574); await handle.close();
  const {id,inputs} = await f.load("large.lib");
  const source = inputs[0].source;
  assert.deepEqual(Object.keys(inputs[0]).sort(),["name","source"]);
  assert.equal(source.size,size);
  assert.equal(source.chunkBytes,catalogue.inputTransfer.chunkBytes);
  const chunk = offset => f.send("input-chunk",{id,inputId:source.id,offset});
  await assert.rejects(chunk(0),{code:"INVALID_STATE"});
  await f.send("grant",{id});
  for (const offset of [-1,0.5,"0",size+1]) await assert.rejects(chunk(offset),{code:"INVALID_ARGUMENT"});
  await assert.rejects(f.send("input-chunk",{id,inputId:"not-this-source",offset:0}),{code:"ACCESS_DENIED"});
  const first = await chunk(0), second = await chunk(source.chunkBytes);
  assert.equal(Buffer.from(first.data,"base64").length,source.chunkBytes);
  assert.deepEqual(Buffer.from(first.data,"base64").subarray(-2),Buffer.from([0xf0,0x9f]));
  assert.deepEqual(Buffer.from(second.data,"base64").subarray(0,2),Buffer.from([0x98,0x80]));
  assert.deepEqual(await chunk(0),first);
  assert.deepEqual(await chunk(size),{offset:size,data:"",eof:true});
  const other = await f.broker.handle({version:1,op:"join",token:f.broker.pair},false);
  await assert.rejects(f.broker.handle({version:1,...other,op:"input-chunk",id,inputId:source.id,offset:0},false),{code:"ACCESS_DENIED"});
  await f.send("ack",{id,result:{}});
  assert.ok(f.streams.every(closed => closed()));
  await assert.rejects(chunk(0),{code:"INVALID_STATE"});
  assert.equal((await f.load("large.lib",["design","open"])).error.code,"FILE_LIMIT");
  assert.equal((await f.load("private.lib")).error.code,"ACCESS_DENIED");
});

test("small and gzip Liberty files use opaque byte descriptors and retain the original compressed bytes", async t => {
  const f = await fixture(t), bytes = Buffer.from([31,139,8,0,255]);
  await writeFile(join(f.root,"cell.LIB.GZ"),bytes);
  const {id,inputs} = await f.load("cell.LIB.GZ",["files","import"]);
  await f.send("grant",{id});
  const result = await f.send("input-chunk",{id,inputId:inputs[0].source.id,offset:0});
  assert.deepEqual(Buffer.from(result.data,"base64"),bytes);
  assert.equal(result.eof,true);
  await f.send("leave");
  assert.ok(f.streams.every(closed => closed()));
});

test("a failed source is revoked once while the browser owns the mixed batch receipt", async t => {
  const f = await fixture(t), path = join(f.root,"cell.lib");
  await writeFile(path,"library(a) {}");
  await writeFile(join(f.root,"next.v"),"module next; endmodule");
  const {id,inputs} = await f.load("cell.lib",["files","import","next.v"]);
  const source = inputs.find(file => file.source).source;
  await f.send("grant",{id});
  await writeFile(path,"library(changed) {}");
  await assert.rejects(f.send("input-chunk",{id,inputId:source.id,offset:0}),{code:"FILE_CHANGED"});
  const receipt = await f.send("status",{id});
  assert.equal(receipt.status,"executing");
  assert.equal(inputs.find(file => file.name === "next.v").text,"module next; endmodule");
  assert.equal(f.logs.length,1);
  assert.ok(f.logs[0][1] instanceof Error);
  assert.equal(f.logs[0][2].operation,"input-chunk");
  assert.equal(f.logs[0][2].requestId,id);
  assert.equal(f.logs[0][2].fileName,"cell.lib");
  assert.equal(f.logs[0][2].documentId,"library-test");
  assert.ok(f.streams.every(closed => closed()));
  await assert.rejects(f.send("input-chunk",{id,inputId:source.id,offset:0}),{code:"ACCESS_DENIED"});
  const result = {partial:true,files:[{name:"cell.lib",status:"failed"},{name:"next.v",status:"committed"}]};
  const final = await f.send("ack",{id,result});
  assert.equal(final.status,"partial");
  assert.deepEqual(final.result,result);
  assert.deepEqual(await f.send("ack",{id,result}),final);
  assert.equal(f.logs.length,1);
});

test("disconnect interrupts a pending chunk without logging its late error", async t => {
  const f = await fixture(t);
  await writeFile(join(f.root,"cell.lib"),"library(a) {}");
  const {id,inputs} = await f.load("cell.lib");
  await f.send("grant",{id});
  let release, enter;
  const entered = new Promise(resolve => { enter = resolve; });
  f.opened[0].readChunk = () => { enter(); return new Promise((resolve,reject) => { release = () => reject(new Error("late I/O failure")); }); };
  const pending = f.send("input-chunk",{id,inputId:inputs[0].source.id,offset:0});
  await entered;
  await f.send("leave");
  release();
  await assert.rejects(pending,{code:"CANCELLED"});
  assert.ok(f.streams.every(closed => closed()));
  assert.deepEqual(f.logs,[]);
});

test("picker input retries revoke prior sources and failed batch preparation releases opened sources", async t => {
  const f = await fixture(t);
  await writeFile(join(f.root,"cell.lib"),"library(a) {}");
  const large = await open(join(f.root,"large.v"),"w");
  await large.truncate(17 * 1024 * 1024); await large.close();
  const {requestId:id} = await f.broker.handle({version:1,op:"command",page:f.page.page,argv:["files","submit"]},true);
  await f.send("poll"); await f.send("grant",{id});
  const selected = await f.send("picker-files",{id,argv:["files","import","cell.lib"]});
  await assert.rejects(f.send("picker-files",{id,argv:["files","import","cell.lib","large.v"]}),{code:"FILE_LIMIT"});
  assert.ok(f.streams.every(closed => closed()));
  await assert.rejects(f.send("input-chunk",{id,inputId:selected.files[0].source.id,offset:0}),{code:"ACCESS_DENIED"});
});

test("streamed reads detect a same-size rewrite during a chunk", async t => {
  const f = await fixture(t), path = join(f.root,"changing.lib");
  await writeFile(path,"original");
  await utimes(path,new Date(0),new Date(0));
  const probe = await open(path,"r"), handleType = Object.getPrototypeOf(probe);
  await probe.close();
  const read = handleType.read;
  let mutate = false;
  t.mock.method(handleType,"read",async function(buffer,offset,length,...rest) {
    const result = await read.call(this,buffer,offset,length,...rest);
    if (mutate) {
      mutate = false;
      await writeFile(path,"rewritten".slice(0,8));
      // Force a distinct timestamp even on coarse-resolution test filesystems.
      await this.utimes(new Date(1000),new Date(1000));
    }
    return result;
  });
  const {id,inputs} = await f.load("changing.lib");
  await f.send("grant",{id});
  mutate = true;
  await assert.rejects(f.send("input-chunk",{id,inputId:inputs[0].source.id,offset:0}),{code:"FILE_CHANGED"});
  assert.equal(f.logs.length,1);
});
