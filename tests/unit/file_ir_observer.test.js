import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { observeFileIrAcceptance } from "../e2e/file_ir_acceptance.mjs";

const marker = "discarded_server_comment_430";
const base64 = text => Buffer.from(text).toString("base64");

async function observe(t) {
  for (const key of ["NGB_RELEASE_EVIDENCE", "NGB_RELEASE_AUDIT", "NGB_RELEASE_COMMIT"]) {
    const old = process.env[key];
    process.env[key] = "observer-test";
    t.after(() => { if (old == null) delete process.env[key]; else process.env[key] = old; });
  }
  const context = Object.assign(new EventEmitter(), {
    exposeFunction() {}, addInitScript() {},
    route(path, handler) { this.handler = handler; },
    unroute(path, handler) { assert.equal(handler, this.handler); delete this.handler; }
  });
  const report = {};
  const stop = await observeFileIrAcceptance({context, adapter:"node", scenario:"standard", report});
  function send(fields, packet, path = "/__ngb/workbench") {
    const req = {method:() => fields ? "POST" : "GET", url:() => path, frame:() => context,
      postData:() => JSON.stringify(fields), postDataJSON:() => fields};
    context.emit("request", req);
    context.emit("response", {request:() => req,
      body:async () => Buffer.from(typeof packet === "string" ? packet : JSON.stringify(packet))});
  }
  function frame(id, index, done, ...tokens) {
    send({op:"input-ir", inputId:id, index}, {frame:{id, index, done, tokens, kind:"netlist", version:1}});
  }
  return {context, send, frame, finish:async () => { await stop(); return report.ir; }};
}

test("inspect context updates before navigation without replaying or counting a reply twice", async t => {
  const {context, finish} = await observe(t);
  let calls = 0, disposed = 0, aborted = 0;
  for (const bad of [false, true]) {
    const data = {op:"context-update"};
    const request = {method:() => "POST", url:() => "/__ngb/workbench",
      postDataJSON:() => data, postData:() => JSON.stringify(data)};
    context.emit("request", request);
    await context.handler({
      request:() => request,
      async fetch(options) {
        calls++;
        assert.deepEqual(options, {maxRedirects:0, maxRetries:0});
        if (bad) throw new Error("response unavailable");
        return {body:async () => Buffer.from(marker), dispose() { disposed++; }};
      },
      async fulfill() {
        context.emit("response", {request:() => request, body:async () => { throw new Error("navigated"); }});
      },
      async abort() { aborted++; }
    });
  }
  const ir = await finish();
  assert.deepEqual([calls, disposed, aborted, ir.leaked, ir.unreadable], [2, 1, 1, 1, 1]);
});

test("release observer detects escaped, encoded and injected source on control and both startup routes", async t => {
  const {send, finish} = await observe(t);
  send({op:"poll"}, '{"job":{"args":["\\u0064iscarded_server_comment_430"]}}');
  send({op:"ack", result:base64(marker)}, {error:{message:base64("error " + marker)}});
  send({op:"picker-files"}, {files:[{source:{version:1}, unexpected:marker}]});
  send(null, {version:1, inputs:{netlist:{text:"unexpected"}}}, "/__ngb_startup__.json");
  send(null, {version:1, inputs:{}, target:{module:marker}}, "/__ngb_startup_target__.json");
  const ir = await finish();
  assert.deepEqual([ir.unreadable, ir.uploads, ir.leaked], [0, 1, 5]);
  assert.ok(!JSON.stringify(ir).includes(marker));
});

test("release observer checks split raw, Base64 and UTF-16 strings across interleaved frames and retries", async t => {
  const {frame, finish} = await observe(t);
  const encoded = base64("x".repeat(768) + marker);
  frame("one", 0, false, ["part",marker.slice(0, 9)]);
  frame("two", 0, false, ["part",encoded.slice(0, -17)]);
  frame("one", 0, false, ["part",marker.slice(0, 9)]);
  frame("two", 1, true, encoded.slice(-17));
  frame("one", 1, true, marker.slice(9));
  const hex = [...marker].map(ch => ch.charCodeAt(0).toString(16).padStart(4,"0")).join("");
  frame("three", 0, false, ["utf16",hex.slice(0, 40)]);
  frame("three", 1, true, ["utf16",hex.slice(40)], "");
  const ir = await finish();
  assert.deepEqual([ir.unreadable, ir.leaked], [0, 3]);
});

test("release observer accepts legal expression text, CI fields, BLIF mapping and separate strings", async t => {
  const {send, frame, finish} = await observe(t);
  send(null, {version:2}, "/__ngb_startup__.json");
  send(null, {version:1, inputs:{}, target:{module:"top"}}, "/__ngb_startup_target__.json");
  send({op:"poll"}, {text:"X ^ Y", ci:"in", oldCiLv:1, newCiLv:2, mapping:".names X Y"});
  frame("one", 0, false, marker.slice(0, 9));
  frame("two", 0, true, marker.slice(9));
  frame("one", 1, true, marker.slice(9));
  const ir = await finish();
  assert.deepEqual([ir.unreadable, ir.leaked, ir.uploads, ir.frames.netlist], [0, 0, 0, 3]);
});
