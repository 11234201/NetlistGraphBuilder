import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createStartupIr } from "../../tools/workbench_startup_ir.mjs";
import { parseTextInput } from "../../native/file_ir/parse_text.js";
import { executeStartupManifest, fetchStartupManifest } from "../../src/app/startupController.js";
import { fetchStartupIr, startupToken } from "../../src/app/startup_ir.js";

const fixture = path => fileURLToPath(new URL("../fixtures/" + path, import.meta.url));
const inputs = {netlist:fixture("multibit/01_vector_mux.v"), cellConfig:fixture("multibit/01_vector_mux_cell_config.json")};
const target = {module:"top"};
const denied = {code:"ACCESS_DENIED"};
function page(hash) {
  const map = new Map();
  return {
    location:{pathname:"/", search:"?startup=1", hash},
    performance:{getEntriesByType:() => [{type:"reload"}]},
    history:{replaceState(state, _, url) { this.state = state; this.url = url; }},
    sessionStorage:{getItem:k => map.get(k) ?? null, setItem:(k,v) => map.set(k,v), removeItem:k => map.delete(k)}
  };
}

test("startup snapshot opens before join and is consumed without source text or access keys", async () => {
  let now = 1;
  const service = await createStartupIr({inputs,target}, () => false, () => now);
  const calls = [];
  const fetch = async (url, opts) => {
    assert.equal(url, "/__ngb/workbench");
    const message = JSON.parse(opts.body);
    assert.equal(message.page, undefined);
    calls.push(message.op);
    const result = service.read(message);
    return {ok:true, json:async () => structuredClone(result)};
  };
  const windowTarget = page("#startupIr=" + service.token + "&ngb=pair");
  const manifest = await fetchStartupManifest("?startup=1", fetch, {windowTarget});
  assert.equal(windowTarget.history.url, "/?startup=1#ngb=pair");
  assert.equal(manifest.version, 2);
  assert.equal(manifest.inputs.netlist.preparedNetlist.parsed.modules[0].name, "top");
  assert.ok(manifest.inputs.cellConfig.preparedAttachment.cells);
  assert.ok(!JSON.stringify(manifest).includes("脱敏样例"));
  for (const input of Object.values(manifest.inputs)) assert.ok(!("text" in input));
  assert.equal(manifest.access, undefined);
  const applied = [];
  const order = ["configureTarget", "loadCellConfig", "loadNetlist", "ensureDesign", "selectModule", "ready"];
  await executeStartupManifest(manifest, Object.fromEntries(order.map(key => [key, () => applied.push(key)])));
  assert.deepEqual(applied, order);
  await assert.rejects(executeStartupManifest(structuredClone(manifest), {}), /Unsupported/);
  assert.deepEqual(calls, ["startup-open","startup-ir","startup-ir","startup-close"]);
  windowTarget.location.hash = "";
  assert.equal(startupToken(windowTarget), service.token);
  windowTarget.history.state = null;
  assert.equal(startupToken(windowTarget), null);
  await assert.rejects(fetchStartupManifest("?startup=1", async () => ({ok:true,json:async () => ({version:2})}),
    {windowTarget}), denied);
  const open = {op:"startup-open", token:service.token, startupIr:1};
  const {access,inputs:grants} = service.read(open);
  const request = {op:"startup-ir",access,inputId:grants.netlist.source.id,index:0};
  assert.throws(() => service.read({...open, token:"invalid"}), denied);
  assert.throws(() => service.read({...request,inputId:"unknown"}), denied);
  assert.throws(() => service.read({...request,index:0.5}), denied);
  assert.throws(() => service.read({...request,op:"submit"}), denied);
  assert.deepEqual(service.read(request), service.read(request));
  now += 45_001;
  assert.throws(() => service.read(request), denied);
  now += 600_000;
  assert.throws(() => service.read(open), denied);
});

test("malformed configuration errors retain location without native JSON excerpts", () => {
  assert.throws(() => parseTextInput("cell-config", "PRIVATE_INPUT", "bad.json"), e =>
    e.name === "SyntaxError" && !!e.line && !!e.column && !e.stack.includes("PRIVATE_INPUT"));
});

test("startup preflight rejects invalid module and protected inputs before publishing", async () => {
  const only = {netlist:inputs.netlist};
  await assert.rejects(createStartupIr({inputs:only,target:{module:"missing"}}, () => false),
    e => e.code === "startup.module-not-found" && e.stack.includes("parse_text.js"));
  await assert.rejects(createStartupIr({inputs:only,target}, () => true), denied);
});

test("malformed startup descriptors and aborted reads release authorization without applying inputs", async () => {
  for (const malformed of [true,false]) {
    const seen = [], controller = new AbortController();
    const fetch = async (_, opts) => {
      const {op} = JSON.parse(opts.body);
      seen.push(op);
      if (op === "startup-ir") controller.abort();
      if (op === "startup-close") throw new Error("Disconnected");
      const file = {name:"example.v", source:{kind:"netlist", size:8, id:"id", version:1,
        compressed:false, serverRef:"1234567890123456"}};
      if (malformed) file.text = "unexpected";
      return {ok:true, json:async () => ({version:2, access:"read", inputs:{netlist:file}, target})};
    };
    await assert.rejects(fetchStartupIr("token", fetch, controller.signal),
      malformed ? {code:"INVALID_INPUT_SOURCE"} : {name:"AbortError"});
    assert.deepEqual(seen, malformed ? ["startup-open","startup-close"] : ["startup-open","startup-ir","startup-close"]);
  }
});
