import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createWorkbenchEvents, normalizeWorkbenchEvent } from "../../tools/workbench_events.mjs";
import { createBroker } from "../../tools/workbench_broker.mjs";

const event = (overrides = {}) => ({topic:"selection", side:null, documentRevision:1,
  objectRef:{kind:"net",localId:"net:a[7:4]",signalSpan:{msb:7,lsb:4}},occurrencePath:["u0"],...overrides});

function connection(hub, {token="test-pair",lastId,topics="selection",remoteAddress="127.0.0.1",origin,host="127.0.0.1:4173"} = {}) {
  const res = new EventEmitter();
  res.text = "";
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
  res.flushHeaders = () => {};
  res.write = text => { res.text += text; return !res.slow; };
  res.end = text => { res.text += text || ""; res.emit("close"); };
  res.destroy = () => res.emit("close");
  const headers = {host,authorization:"Bearer " + token};
  if (lastId !== undefined) headers["last-event-id"] = lastId;
  if (origin) headers.origin = origin;
  const req = {url:"/api/workbench/events?topics=" + topics, method:"GET",headers,socket:{remoteAddress}};
  assert.equal(hub.route(req,res),true);
  return res;
}
const decoded = response => [...response.text.matchAll(/^data: (.*)$/gm)].map(match => JSON.parse(match[1]));

test("event envelopes preserve canonical multi-bit selections, copy inputs and reject unbounded/polluted data", () => {
  const source = event();
  const result = normalizeWorkbenchEvent(source);
  result.objectRef.localId = "other";
  assert.equal(source.objectRef.localId,"net:a[7:4]");
  for (const invalid of [event({documentRevision:-1}), event({documentRevision:Infinity}), event({documentRevision:1.5}),
    event({side:"C"}), event({topic:"hover"}),event({occurrencePath:new Array(65).fill("u")}),
    event({objectRef:JSON.parse('{"__proto__":{"bad":true}}')}),event({objectRef:{constructor:{}}}),
    event({objectRef:{source:"x".repeat(4097)}}),event({snapshot:{}})]) {
    assert.throws(() => normalizeWorkbenchEvent(invalid),error => ["INVALID_ARGUMENT","REQUEST_LIMIT"].includes(error.code));
  }
});

test("optional Provider event source scope survives transport only when it matches the committed reference", () => {
  const sourceScope = { documentId: "doc", designId: "chip", sourceRevision: 1, moduleName: "child",
    rootModuleName: "top", occurrencePath: ["u0"] };
  const source = event({ objectRef: { documentId: "doc", unitId: "child", kind: "net", localId: "escaped[3:0]", occurrencePath: ["u0"] }, sourceScope });
  const normalized = normalizeWorkbenchEvent(source);
  assert.deepEqual(normalized.sourceScope, sourceScope);
  normalized.sourceScope.occurrencePath.push("mutation");
  assert.deepEqual(sourceScope.occurrencePath, ["u0"]);
  const reference = { canonicalId: "escaped[3:0]", displayName: "\\escaped[3:0] ", escaped: true, kind: "net",
    moduleName: "child", occurrencePath: ["u0"], signalSpan: null };
  assert.deepEqual(normalizeWorkbenchEvent({ ...source, sourceScope: { ...sourceScope, reference } }).sourceScope.reference, reference);
  assert.equal(normalizeWorkbenchEvent({ ...source, sourceScope: { ...sourceScope, reference: null } }).sourceScope.reference, null);
  for (const patch of [{ kind: "cell" }, { moduleName: "other" }, { occurrencePath: [] }, { canonicalId: "" },
    { signalSpan: { signalId: "other", left: 3, right: 0 } }, { extra: true }]) {
    assert.throws(() => normalizeWorkbenchEvent({ ...source, sourceScope: { ...sourceScope, reference: { ...reference, ...patch } } }), { code: "INVALID_ARGUMENT" });
  }
  for (const patch of [{ sourceRevision: 2 }, { sourceRevision: true }, { rootModuleName: "" }, { documentId: "other" },
    { moduleName: "wrong" }, { occurrencePath: [] }, { unexpected: 1 }]) {
    assert.throws(() => normalizeWorkbenchEvent({ ...source, sourceScope: { ...sourceScope, ...patch } }), { code: "INVALID_ARGUMENT" });
  }
});

test("SSE requires bearer pairing, same origin and loopback; diagnostics retain errors without credentials", t => {
  const logs = [];
  const hub = createWorkbenchEvents({token:"test-pair",log:{error:(...args) => logs.push(args)}});
  t.after(hub.close);
  for (const [options,status] of [[{token:"wrong"},401],[{token:"ü".repeat(9)},401],
    [{remoteAddress:"10.0.0.1"},403],[{origin:"http://example.test"},403],[{host:"example.test:4173"},403],
    [{topics:"hover"},400],[{topics:""},400],[{lastId:"-1"},400],[{lastId:"9007199254740992"},400],[{lastId:"1"},400]]) {
    assert.equal(connection(hub,options).status,status);
  }
  assert.equal(hub.subscribed(),false);
  assert.ok(logs.every(row => row[1] instanceof Error && row[2].operation === "workbench.events" && row[2].code));
  assert.ok(logs.every(row => !row[1].message.includes("test-pair")));
});

test("SSE emits strict IDs, filters topics, replays at most 128 events and isolates input mutation", t => {
  const hub = createWorkbenchEvents({token:"test-pair",sessionId:"session"});
  t.after(hub.close);
  assert.deepEqual(hub.publish(event(),"p1"),{eventsSubscribed:false});
  const a = connection(hub);
  const revision = connection(hub,{topics:"revision"});
  assert.equal(a.headers.connection,"close");
  assert.equal(a.useChunkedEncodingByDefault,false);
  const source = event();
  assert.equal(hub.publish(source,"p1").eventId,1);
  source.objectRef.localId = "mutated";
  assert.equal(decoded(a)[0].objectRef.localId,"net:a[7:4]");
  assert.equal(decoded(a)[0].sessionId,"session");
  assert.equal(decoded(a)[0].pageId,"p1");
  hub.publish(event({topic:"revision",objectRef:null}),"p2");
  assert.equal(decoded(revision).length,1);
  assert.equal(decoded(revision)[0].eventId,2);
  for (let i=0; i<130; i++) hub.publish(event({side:"B"}),"p3");
  const replay = connection(hub,{lastId:"0",topics:"selection,revision"});
  const ids = decoded(replay).map(row => row.eventId);
  assert.equal(ids.length,128);
  assert.equal(ids[0],5);
  assert.equal(ids.at(-1),132);
  const exact = connection(hub,{lastId:"130"});
  assert.deepEqual(decoded(exact).map(row => row.eventId),[131,132]);
});

test("SSE slow/disconnected subscribers are bounded, cleaned and logged once even if log sink fails", t => {
  const logs = [];
  let changes=0;
  const hub=createWorkbenchEvents({token:"test-pair",onChange:()=>changes++,log:{write:(...args)=>{logs.push(args);throw Error("sink");}}});
  t.after(hub.close);
  const a=connection(hub), b=connection(hub);
  a.slow=b.slow=true;
  hub.publish(event(),"p1");
  assert.equal(hub.subscribed(),false);
  assert.equal(logs.length,1);
  assert.equal(logs[0][3].code,"events.disconnected");
  assert.ok(logs[0][3].error instanceof Error);
  assert.equal(changes,4);
  const clients=[];
  for(let i=0;i<8;i++)clients.push(connection(hub));
  assert.equal(connection(hub).status,429);
  hub.close();
  assert.equal(hub.subscribed(),false);
});

test("broker owns page identity, authenticates publication and wakes long polling when subscribers change", async t => {
  const broker=createBroker({files:{},log:{error(){}}});
  t.after(broker.close);
  const identity=await broker.handle({version:1,op:"join",token:broker.pair},false);
  const send=(op,fields={})=>broker.handle({version:1,...identity,op,...fields},false);
  assert.equal(identity.eventsSubscribed,false);
  assert.deepEqual(await send("events-status"),{eventsSubscribed:false});
  await assert.rejects(broker.handle({version:1,...identity,connection:"wrong",op:"events-publish",event:event()},false),{code:"PAGE_UNAVAILABLE"});
  const polled=send("poll",{waitMs:5000,lane:"work"});
  const stream=connection(broker.events,{token:broker.pair});
  assert.equal((await polled).eventsSubscribed,true);
  assert.equal((await send("events-publish",{event:event({side:"B"})})).eventId,1);
  assert.equal(decoded(stream)[0].pageId,identity.page);
  assert.equal(decoded(stream)[0].side,"B");
  stream.end();
  assert.equal((await send("events-status")).eventsSubscribed,false);
  // Subscription changes between long polls must not get lost during the
  // browser's ordinary 160ms gap between receive calls.
  const replacement=connection(broker.events,{token:broker.pair});
  const duringGap=send("poll",{waitMs:5000,lane:"work"});
  let timeout;
  try {
    const result=await Promise.race([duringGap,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error("Missed subscription generation")),100);})]);
    assert.equal(result.eventsSubscribed,true);
  } finally {clearTimeout(timeout);replacement.end();}
});
