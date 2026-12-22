import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkbenchFiles } from "../../tools/workbench_files.mjs";
import { createBroker } from "../../tools/workbench_broker.mjs";
import { readRemoteNetlist } from "../../src/app/remote_input_source.js";
import { restoreServerSources, takeRemoteConnection } from "../../src/app/remote_connection.js";
import { createSourceIdentity, designSourceRef, createDesignSourceIdentity } from "../../src/persistence/source_identity.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { encodeFileIrFrames } from "../../src/foundation/file_ir_frames.js";

const text = "/* 原文不可见 */ module top(input a,output y); BUF one(.A(a),.Y(y)); endmodule";
const name = "网表.sv";
const code = "ACCESS_DENIED";
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "ngb-ir-v-"));
  const path = join(root,name);
  await writeFile(path,text);
  const logs = [];
  const files = await createWorkbenchFiles([root], () => false);
  const broker = createBroker({ files, libertyIr:true, log:{error(...values) { logs.push(values); }} });
  t.after(async () => { broker.close(); await rm(root, {recursive:true,force:true}); });
  const pages = [];
  const joinPage = async (options = {}) => {
    const page = await broker.handle({op:"join",token:broker.pair,version:1,libertyIr:1,netlistIr:1,...options},false);
    pages.push(page);
    return page;
  };
  const page = await joinPage();
  const send = (op,fields,who = page) => broker.handle({ version:1,...who, op,...fields },false);
  const issue = (argv,who = page) => broker.handle({version:1,page:who.page,cwd:root,op:"command",argv},true);
  const load = async (argv = ["design","open",name]) => {
    const result = await issue(argv);
    assert.equal(result.status,"queued",JSON.stringify(result));
    const id = result.requestId;
    const { job } = await send("poll", {});
    const { files:[file] } = await send("inputs", {id});
    assert.ok(!JSON.stringify({job,file}).includes("原文不可见"));
    assert.deepEqual(job.args,argv[0] === "compare" ? [argv[2]] : []);
    assert.equal((await send("grant",{id})).granted,true);
    const model = await readRemoteNetlist(file,id,fields => send("input-ir",fields),{});
    await send("ack",{id,result:{loaded:true}});
    return model;
  };
  return {load, broker, send, issue, page, joinPage, path, logs, root};
}

test("structural IR is authorized by page and connection and restores alongside a private local source", async t => {
  const f = await fixture(t);
  const result = await f.load(["compare","design","B",name]);
  assert.deepEqual(result.parsed,parseVerilog(text));
  assert.deepEqual(result.identity,createSourceIdentity(name,text));
  assert.equal(result.size,text.length);
  assert.equal(result.text,undefined);
  const ref = designSourceRef(result);
  const { serverRef } = ref;
  await assert.rejects(f.send("restore-open",{serverRef}),{code});
  await assert.rejects(f.send("restore-open",{serverRef},await f.joinPage()),{code});
  const trace = [];
  const w = {
    sessionStorage:{getItem:key => key.endsWith("token") ? f.broker.pair : JSON.stringify(f.page)},
    location:{hash:""},performance:{getEntriesByType:()=>[{type:"reload"}]},
    async fetch(url,{body}) {
      assert.ok(!body.includes("private local") && !body.includes("原文不可见") && !body.includes(f.root));
      const b = JSON.parse(body);
      trace.push(b.op);
      const result = await f.broker.handle(b,false);
      return {ok:true,json:async()=>result};
    }
  };
  const sourceFiles = [{name:"local.v",text:"/* private local */ module mod();endmodule"},ref];
  const session = { sourceFiles, sourceLabel:"both",sourceIdentity:createDesignSourceIdentity("both",sourceFiles) };
  const restored = await restoreServerSources(session,{},w);
  assert.deepEqual(restored.sourceFiles[1],result);
  assert.equal(session.sourceFiles[1].parsed,undefined);
  assert.deepEqual(trace,["join","restore-open","restore-ir","restore-close"]);
  const next = takeRemoteConnection(w);
  assert.equal(next.page,f.page.page);
  assert.notEqual(next.connection,f.page.connection);
  assert.equal(takeRemoteConnection(w),undefined);
  await assert.rejects(f.send("restore-open",{serverRef}),{code:"PAGE_UNAVAILABLE"});
  await assert.rejects(f.send("restore-open",{serverRef,path:f.path},next),{code});
  await assert.rejects(f.send("restore-open",{serverRef:"unknown"},next),{code});
  await writeFile(f.path,text.replace("one","two"));
  await assert.rejects(f.send("restore-open",{serverRef},next),{code:"FILE_CHANGED"});
  assert.equal(f.logs.at(-1)[2].operation,"restore-open");
  assert.equal(f.logs.at(-1)[2].page,next.page);
  await assert.rejects(restoreServerSources({...session,sourceFiles:sourceFiles.slice(1)}, {}, w),
    {code:"session.server-file-unavailable"});
});

test("unnegotiated and oversized netlists refuse the whole batch; inline text does not grant restore",async t=>{
  const f = await fixture(t);
  assert.equal((await f.issue(["design","open",name],await f.joinPage({netlistIr:0}))).error.code,"UNAVAILABLE");
  const inline = await f.load(["design","open","--text",text]);
  const next = await f.joinPage({page:f.page.page,resume:f.page.resume,reload:true});
  await assert.rejects(f.send("restore-open",{serverRef:inline.serverRef},next),{code});
  for (const [bytes,paths] of [[16*1024**2+1,[name]],[12*1024**2+1,[name,name]]]) {
    await truncate(f.path,bytes);
    assert.equal((await f.issue(["files","import",...paths],next)).error.code,"FILE_LIMIT");
    assert.equal((await f.send("poll",{},next)).job,undefined);
  }
});

test("a malformed source model, mismatched identity or arbitrary text cannot enter netlist assembly",async()=>{
  const source = {kind:"netlist",version:1,compressed:false,size:Buffer.byteLength(text),id:"test",serverRef:"r".repeat(32)};
  const base = {name,size:text.length,parsed:parseVerilog(text),identity:createSourceIdentity(name,text)};
  for (const mutate of [m=>m.text=text, m=>m.identity.name="wrong.v",m=>m.parsed.modules[0].sourceFile="fake.v",
    m=>m.parsed.modules[0].cells[0].pins[0].net=1, m=>m.parsed.modules.length=0]) {
    const bad = structuredClone(base);
    mutate(bad);
    const [frame] = encodeFileIrFrames(bad,{kind:"netlist",id:source.id});
    await assert.rejects(readRemoteNetlist({source,name},"job",async()=>({frame}),{}),{code:"netlist.invalid-source"});
  }
});
