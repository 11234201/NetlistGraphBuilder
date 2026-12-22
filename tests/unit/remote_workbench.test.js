import test from "node:test";
import assert from "node:assert/strict";
import {readFile, mkdtemp, writeFile, readdir, rm, stat, mkdir, symlink, open, utimes, realpath} from "node:fs/promises";
import {join, parse} from "node:path";
import {tmpdir} from "node:os";
import {createBroker, catalogue, parseCommand} from "../../tools/workbench_broker.mjs";
import {createWorkbenchFiles} from "../../tools/workbench_files.mjs";
import {privatePathGuard} from "../../tools/workbench_paths.mjs";
import {linuxListenerInode, workbenchCall} from "../../tools/workbench_ipc.mjs";
import {makeLauncherState, prepareLauncherState, writeLauncherState} from "../../tools/launcher-state.mjs";
import {executeWorkbenchCommand, remoteHost} from "../../tools/workbench_terminal.mjs";
import {createAigCollection} from "../../src/app/aig_collection.js";
import {createAigCollectionStorage} from "../../src/persistence/aig_collection_storage.js";

test("default browser scope follows user permissions while its initial directory stays at startup cwd", async t => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), "ngb-default-browse-")));
  t.after(() => rm(outside, {recursive:true, force:true}));
  const hidden = join(outside, "private.state"), source = join(outside, "design.v");
  await writeFile(hidden, "private");
  await writeFile(source, "module top; endmodule");
  const files = await createWorkbenchFiles([], path => path === hidden);
  assert.equal(files.defaultPath, await realpath(process.cwd()));
  assert.ok(files.roots.includes(parse(files.defaultPath).root));
  assert.equal((await files.list("", "", 1)).path, files.defaultPath);
  assert.deepEqual((await files.list(outside, "", 1)).entries, [{name:"design.v",directory:false}]);
  assert.equal((await files.read(source, true)).text, "module top; endmodule");
  await assert.rejects(files.read(hidden, true), {code:"ACCESS_DENIED"});
  const cwdOnly = await createWorkbenchFiles([process.cwd()], () => false);
  assert.equal(cwdOnly.defaultPath, files.defaultPath);
  // TMPDIR may be inside the checkout. Use a contained root so its parent
  // is always outside the permitted tree, regardless of the runner's cwd.
  const allowed = join(outside, "allowed");
  await mkdir(allowed);
  const restricted = await createWorkbenchFiles([allowed], () => false);
  assert.equal((await restricted.list("", "", 1)).path, allowed);
  await assert.rejects(restricted.list(outside, "", 1), {code:"ACCESS_DENIED"});
});

test("private state, lock, temporary files and session directories share canonical protection", async t => {
  const root = await mkdtemp(join(tmpdir(), "ngb-guard-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const actual = join(root, "actual"), linked = join(root, "linked"), session = join(actual, "session");
  await mkdir(session, {recursive:true});
  await symlink(actual, linked, process.platform === "win32" ? "junction" : "dir");
  const state = join(actual, "state.json");
  const guard = privatePathGuard(join(linked, "state.json"), join(linked, "session"), {contains: () => false});
  const files = await createWorkbenchFiles([linked], guard);
  for (const path of [state, state + ".lock", state + ".tmp." + process.pid, join(session, "private")]) {
    await writeFile(path, "fixture");
    await assert.rejects(files.read(path, true), {code:"ACCESS_DENIED"});
    await assert.rejects(files.output(path, "fixture", true), {code:"ACCESS_DENIED"});
    if (process.platform === "win32") assert.equal(guard(path.toUpperCase()), true);
  }
  const listing = await files.list(linked, "", 1);
  assert.equal(listing.entries.length, 0);
});

test("Linux control ownership follows the stream listener during concurrent requests", () => {
  const path = "/private session/workbench.sock";
  const accepted = "00000000: 00000003 00000000 00000000 0001 03 123 " + path;
  const listener = "00000000: 00000002 00000000 00010000 0001 01 321 " + path;
  for (const rows of [[accepted, listener], [listener, accepted]]) {
    assert.equal(linuxListenerInode(rows.join("\n"), path), "321");
  }
  assert.equal(linuxListenerInode(accepted, path), null);
  assert.equal(linuxListenerInode(listener, path + ".old"), null);
  assert.equal(linuxListenerInode(listener + "\n" + listener.replace("321", "456"), path), null);
});

test("protected export names also match macOS case and normalization aliases", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ngb-private-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const state = join(dir,"état.json");
  const session = join(dir, "private");
  await mkdir(session);
  await writeFile(state, "fixture");
  const guard = privatePathGuard(state, session, {contains:()=>false}, "darwin");
  assert.equal(guard(join(dir,"ÉTAT.JSON".normalize("NFD"))), true);
  assert.equal(guard(join(dir,"ÉTAT.JSON.LOCK")), true);
  assert.equal(guard(join(dir,"PRIVATE","document")), true);
  assert.equal(guard(join(dir,"ordinary.json")), false);
});

test("remote host requires a callable shutdown boundary before creating endpoints", async () => {
  await assert.rejects(remoteHost({}, {}, null), /shutdown callback/);
});

test("in-process workbench commands poll the original request and preserve failed and asynchronous receipts", async () => {
  const calls = [], ctx = {cwd:process.cwd()};
  const failure = {status:"failed", error:{code:"provider.busy"}};
  const run = async body => {
    calls.push(body);
    return body.op === "command" ? {status:"queued", requestId:body.id} : failure;
  };
  const args = ["--timeout","15000","focus","replace","u"];
  assert.equal(await executeWorkbenchCommand(run, args, ctx), failure);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].id);
  assert.deepEqual(calls[1], {version:1,op:"status",id:calls[0].id});
  const job = await executeWorkbenchCommand(run, ["--async", ...args], ctx);
  assert.equal(calls.length, 3);
  assert.notEqual(job.requestId, calls[0].id);
  assert.equal(job.status, "queued");
  await assert.rejects(executeWorkbenchCommand(run, ["--timeout","0","focus","list"], ctx), {code:"INVALID_ARGUMENT"});
  assert.equal(calls.length, 3);
});

test("deferred navigation expires once and still returns its receipt if logging fails", async t => {
  const rows = [];
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const broker = createBroker({files:{},log:{write(...args) { rows.push(args); throw new Error("sink failed"); }}});
  t.after(broker.close);
  const command = {version:1,op:"command",id:"expires",argv:["--deferred","view","whole"]};
  assert.equal((await broker.handle(command,true)).status,"queued");
  now += catalogue.navigation.intentTtlMs;
  const expired = await broker.handle(command,true);
  assert.equal(expired.status,"failed"); assert.equal(expired.error.code,"STALE_DOCUMENT");
  const page = await broker.handle({version:1,op:"join",token:broker.pair,fileIr:1},false);
  assert.equal((await broker.handle({...page,version:1,op:"poll"},false)).job,undefined);
  assert.deepEqual(await broker.handle(command,true),expired);
  assert.equal(rows.length,1); assert.equal(rows[0][0],"warning");
  const details = rows[0][3];
  assert.ok(details.error.stack); assert.equal(details.code,"STALE_DOCUMENT");
  assert.equal(details.operation,"workbench.intent"); assert.equal(details.requestId,"expires");
});

test("expiration rejects an old pulse between sweeps and cannot steal a deferred intent", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const broker = createBroker({files:{},log:{}});
  t.after(broker.close);
  const join = () => broker.handle({version:1,op:"join",token:broker.pair,fileIr:1},false);
  const old = await join();
  now += 45000;
  await broker.handle({version:1,op:"command",id:"next",argv:["--deferred","view","whole"]},true);
  await assert.rejects(broker.handle({...old,version:1,op:"pulse"},false), {code:"PAGE_UNAVAILABLE"});
  const page = await join();
  assert.equal((await broker.handle({...page,version:1,op:"poll"},false)).job.id,"next");
});

test("a failing diagnostic sink cannot make stale incremental work deliverable", async t => {
  const logs = [];
  const broker = createBroker({files:{},log:{error(...args) { logs.push(args); throw new Error("sink failed"); }}});
  t.after(broker.close);
  const page = await broker.handle({version:1,op:"join",token:broker.pair,fileIr:1},false);
  const send = (op, documentVersion) => broker.handle({...page,version:1,op,context:{documentVersion}},false);
  await send("context-update",1);
  await broker.handle({version:1,op:"command",id:"stale",argv:["focus","add","u"]},true);
  assert.equal((await send("poll",2)).job,undefined);
  assert.equal((await broker.handle({version:1,op:"status",id:"stale"},true)).error.code,"STALE_DOCUMENT");
  assert.equal((await send("poll",2)).job,undefined);
  assert.equal(logs.length,1);
  assert.equal(logs[0][1].code,"STALE_DOCUMENT");
  assert.equal(logs[0][2].documentVersion,1);
});

test("pending picker reads discard late success or failure when their page disconnects", async t => {
  for (const readFails of [false, true]) {
    const logs = [];
    let enter, finish;
    const started = new Promise(resolve => { enter = resolve; });
    const files = {roots:["/tmp"], defaultPath:"/tmp", openSource() {
      enter();
      return new Promise((resolve, reject) => {
        finish = () => readFails ? reject(new Error("late read")) : resolve({name:"one.v", size:7,async close(){}});
      });
    }};
    const broker = createBroker({files,log:{error:(...args) => logs.push(args)}});
    t.after(broker.close);
    const page = await broker.handle({version:1,op:"join",token:broker.pair,fileIr:1},false);
    const send = (op,fields={}) => broker.handle({version:1,...page,op,...fields},false);
    const {requestId:id} = await broker.handle({version:1,op:"command",argv:["files","submit"],page:page.page},true);
    await send("poll");
    assert.equal((await send("grant",{id})).granted,true);
    const read = send("picker-files",{id,argv:["files","import","one.v","two.v"]});
    await started;
    await send("leave");
    finish();
    await assert.rejects(read,{code:"CANCELLED"});
    assert.deepEqual(logs, []);
  }
});

test("control calls require an expected PID and shutdown refuses new jobs", async () => {
  await assert.rejects(workbenchCall({pid:0, control:"unused"}, {}), {code:"OWNER_MISMATCH"});
  const broker = createBroker({files:{roots:[]}, log:{}});
  broker.close();
  await assert.rejects(broker.handle({version:1, op:"command", argv:["pages"]}, true), {code:"SERVER_STOPPING"});
});

test("launcher shutdown wakes both authenticated lanes, refuses new jobs and waits for page leave", async t => {
  const broker = createBroker({files:{roots:[]}, log:{}});
  t.after(broker.close);
  const page = await broker.handle({version:1, op:"join", token:broker.pair,fileIr:1}, false);
  const send = (op, fields = {}) => broker.handle({version:1, op, ...page, ...fields}, false);
  const pending = ["cancel", "work"].map(lane => send("poll", {lane, waitMs:5000}));
  let stopped = false;
  const closing = broker.stopPolling().then(() => { stopped = true; });
  assert.deepEqual(await Promise.all(pending), [{stopping:true}, {stopping:true}]);
  assert.deepEqual(await send("poll"), {stopping:true});
  await assert.rejects(send("poll", {connection:"expired"}), {code:"PAGE_UNAVAILABLE"});
  await assert.rejects(broker.handle({version:1, op:"command", argv:["pages"]}, true), {code:"SERVER_STOPPING"});
  assert.equal(stopped, false);
  await send("leave");
  await closing;
  assert.equal(stopped, true);
});

test("R02 starting a second service preserves a live session record during a control outage", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ngb-state-test-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const path = join(dir, "session.json");
  const state = makeLauncherState({stateFile:path, port:4173, url:"http://127.0.0.1:4173/"});
  state.control = join(dir, "temporarily-unavailable");
  await writeLauncherState(state);
  await assert.rejects(prepareLauncherState(path, false), /live process/);
  await assert.rejects(writeLauncherState({...state, owner:"second-service"}), {code:"EEXIST"});
  assert.deepEqual(JSON.parse(await readFile(path,"utf8")), state);
});

test("an outstanding directory listing cannot issue file handles after its page reconnects", async t => {
  let complete;
  const listing = new Promise(resolve => { complete = resolve; });
  const broker = createBroker({files:{roots:["/tmp"], defaultPath:"/tmp", list:() => listing},log:{error(){}}});
  t.after(broker.close);
  const join = fields => broker.handle({version:1,op:"join",token:broker.pair,fileIr:1,...fields},false);
  const first = await join();
  const send = (identity, op) => broker.handle({version:1,...identity,op,path:"/tmp"},false);
  const pending = send(first,"list");
  await send(first,"leave");
  const fresh = await join({page:first.page,resume:first.resume});
  const result = {path:"/tmp",entries:[{name:"source.v",directory:false}]};
  complete(result);
  await assert.rejects(pending,{code:"PAGE_UNAVAILABLE"});
  assert.equal(result.entries[0].handle,undefined);
  assert.match((await send(fresh,"list")).entries[0].handle,/^ngb-file:/);
});

test("R13 duplicate acknowledgements share the export failure and preserve a newer page context", async t => {
  let rejectWrite;
  const output = new Promise((_,reject) => { rejectWrite = reject; });
  const logs = [];
  const broker = createBroker({files:{roots:["/tmp"], defaultPath:"/tmp", output:() => output},log:{error:(...args) => logs.push(args)}});
  t.after(broker.close);
  const page = await broker.handle({version:1,op:"join",token:broker.pair,fileIr:1}, false);
  const send = (op,fields = {}) => broker.handle({version:1,op,...page,...fields}, false);
  const run = argv => broker.handle({version:1,op:"command",argv,page:page.page}, true);
  await send("poll", {context:{documentVersion:1}});
  const {requestId:id} = await run(["svg","export","top.svg"]);
  await send("poll");
  await send("grant",{id});
  const first = send("ack",{id,result:{text:"<svg/>"},context:{documentVersion:1}});
  const second = send("ack",{id,result:{text:"<svg/>"}});
  await send("poll", {context:{documentVersion:2}});
  const error = Object.assign(new Error("Test output write failed"), {code:"EIO"});
  rejectWrite(error);
  const [one,two] = await Promise.all([first,second]);
  assert.deepEqual(one,two);
  assert.equal(one.status,"failed");
  assert.equal(one.error.code,"EIO");
  assert.equal(one.documentVersion,1);
  assert.equal((await run(["page","info",page.page])).result.documentVersion,2);
  assert.equal(logs.length,1);
  assert.equal(logs[0][1],error);
  assert.equal(logs[0][2].requestId,id);
});
test("R04 idle poll wakes on enqueue and large inputs stay bound to the receiving connection", async t => {
  const text = "private-source-text";
  const broker = createBroker({files:{roots:["/tmp"], defaultPath:"/tmp",openSource:async () => ({name:"top.v",size:text.length,async close(){}})},log:{error(){}}});
  t.after(broker.close);
  const run = (op, args, admin = false) => broker.handle({version:1,op,...args},admin);
  const page = await run("join",{token:broker.pair,fileIr:1});
  const other = await run("join",{token:broker.pair,fileIr:1});
  const polling = run("poll",{...page,waitMs:5000});
  await run("command",{id:"separate",argv:["open","top.v"],page:page.page},true);
  const {job} = await polling;
  assert.equal(job.id,"separate");
  assert.equal(job.hasInputs,true);
  assert.ok(!JSON.stringify(job).includes(text));
  await assert.rejects(run("inputs",{...other,id:job.id}),{code:"ACCESS_DENIED"});
  const [file] = (await run("inputs",{...page,id:job.id})).files;
  assert.equal(file.source.kind,"netlist");
  assert.equal(file.source.size,text.length);
  assert.equal(Object.hasOwn(file,"text"), false);
  await run("command",{argv:["job","cancel",job.id]},true);
  await assert.rejects(run("inputs",{...page,id:job.id}),{code:"INVALID_STATE"});
});


test("R01 published grammar matches the eight command groups and five aliases", async () => {
  const plan =
      await readFile(new URL("../../docs/plans/remote_workbench_commands.md", import.meta.url), "utf8");
  const groups = plan.split(/^### 3\.\d+ .*$/m).slice(1, 9).map(section => {
    const block = section.match(/^```text\r?\n([\s\S]*?)^```/m)[1];
    return block.split(/\r?\n/)
        .map(line => line.trim().split(/\s{2,}/)[0])
        .filter(line => /^[a-z]/.test(line));
  });
  assert.deepEqual(groups.map(g => g.length), [17, 26, 35, 34, 16, 24, 7, 26]);
  assert.deepEqual(catalogue.commands.map(c => c.syntax), groups.flat());
  assert.equal(new Set(catalogue.commands.map(c => c.name)).size, 185);
  assert.deepEqual(catalogue.aliases, {
    pages: "page list",
    use: "page use",
    open: "design open",
    add: "design add",
    "add-timing": "timing add"
  });
  assert.ok(catalogue.commands.every(c => c.target && c.capability && c.completion));
  assert.throws(() => parseCommand(["aig", "open", "a", "b"]), {code: "INVALID_ARGUMENT"});
  assert.throws(() => parseCommand(["layout", "spacing", "--wire", "28"]), {code: "INVALID_ARGUMENT"});
  assert.equal(Object.hasOwn(catalogue.optionArity, "wire"), false);
  assert.deepEqual(parseCommand(["layout", "spacing", "--cell", "28"]).opts, {cell: "28"});
  assert.deepEqual(parseCommand(["compare","sync-selection","off"]).args, ["off"]);
  assert.throws(() => parseCommand(["compare","sync-selection","toggle"]), {code:"INVALID_ARGUMENT"});
  assert.throws(() => parseCommand(["compare","sync-selection","on","--side","A"]), {code:"INVALID_SIDE"});
});

test("Level commands accept a single attachment or an explicit paste editor", () => {
  assert.deepEqual(parseCommand(["level","open","seeds.level"]).args, ["seeds.level"]);
  assert.deepEqual(parseCommand(["level","open","--text","a 3","--name","seeds.level"]).opts, {text:"a 3", name:"seeds.level"});
  assert.deepEqual(parseCommand(["text","open","level"]).args, ["level"]);
  assert.deepEqual(catalogue.commands.find(row => row.name === "level open").modes, ["AIG"]);
  assert.throws(() => parseCommand(["level","open","a","b"]), {code:"INVALID_ARGUMENT"});
  assert.throws(() => parseCommand(["level","open","a","--text","b 4"]), {code:"INVALID_ARGUMENT"});
  assert.throws(() => parseCommand(["level","open","a","--side","B"]), {code:"INVALID_SIDE"});
});

test("R03/R04 cancellation at file read, delivery and grant; scoped receipts and deduplication", async t => {
  let unblock, reads = 0;
  const gate = new Promise(r => {
    unblock = r;
  });
  const broker = createBroker({
    files: {
      roots: ["/tmp"], defaultPath:"/tmp",
      async openSource() {
        reads++;
        await gate;
        return {name:"a",size:3,async close(){}};
      }
    },
    log: {error() {}}
  });
  t.after(broker.close);
  const admin = (op, fields = {}) => broker.handle({version: 1, op, ...fields}, true);
  const page = (op, p, fields = {}) => broker.handle({version: 1, op, ...p, ...fields}, false);
  const p = await page("join", {}, {token:broker.pair,fileIr:1});
  const command = (id, ...argv) => admin("command", {id, argv, page: p.page, cwd: "/tmp"});
  await assert.rejects(command("name","page","rename",p.page,"p2"), {code:"NAME_CONFLICT"});
  await command("reserve","page","new","--name","eco");
  await assert.rejects(command("duplicate","page","new","--name","eco"), {code:"NAME_CONFLICT"});
  await assert.rejects(
      broker.handle({version: 2, op: "command", argv: ["open", "a"]}, true), {code: "PROTOCOL_VERSION"});
  await assert.rejects(command("bad", "open"), {code: "INVALID_ARGUMENT"});
  assert.equal(reads, 0);
  const reading = command("read", "open", "a");
  assert.equal((await admin("status", {id: "read"})).status, "reading");
  assert.equal((await command("c", "job", "cancel", "read")).status, "cancelled");
  unblock();
  assert.equal((await reading).status, "cancelled");
  await command("prep", "module", "list");
  const polled = await page("poll", p);
  assert.equal(polled.job.id, "prep");
  assert.equal((await command("c", "job", "cancel", "prep")).status, "cancelled");
  assert.equal((await page("grant", p, {id: "prep"})).granted, false);
  await command("exec", "module", "list");
  await page("poll", p);
  await page("grant", p, {id: "exec"});
  await page("ack", p, {id: "exec", result: ["top"]});
  assert.deepEqual((await command("exec", "module", "list")).result, ["top"]);
  await assert.rejects(command("exec", "module", "open", "different"), {code: "REQUEST_CONFLICT"});
  const clone = await page("join", {}, {token:broker.pair,fileIr:1, page: p.page, resume: p.resume, reload: false});
  assert.notEqual(clone.page, p.page);
  await assert.rejects(page("status", clone, {id: "exec"}), {code: "ACCESS_DENIED"});
  await command("unknown", "module", "list");
  await page("poll", p);
  await page("grant", p, {id: "unknown"});
  await page("leave", p);
  assert.equal((await admin("status", {id: "unknown"})).status, "unknown");
  const again = await page("join", {}, {token:broker.pair,fileIr:1, page: p.page, resume: p.resume, reload: true});
  assert.equal(again.page, p.page);
  assert.equal((await page("poll", again)).job, undefined);
  assert.equal((await page("poll", clone)).job, undefined);
});

test(
    "R08/R09 add validates before creating entries and preserves active graph if activation fails",
    async () => {
      const source = name => ({name, text: name});
      let layouts = 0, collection, fail = false;
      collection = createAigCollection({
        validate(file) {
          if (file.name === "bad")
            throw new Error("broken");
        },
        render() {},
        async activate(file, view) {
          layouts++;
          if (fail)
            throw new Error("Layout failed");
          collection.commit(file, view?.graphId);
        }
      });
      const request = {signal: new AbortController().signal};
      await collection.add([source("same")], request);
      const initial = layouts;
      await collection.add([source("same")], request);
      assert.equal(layouts - initial, 0);
      await assert.rejects(
          collection.add([source("more"), source("bad")], request),
          e => e.files[0].status === "uncommitted" && e.files[1].status === "failed");
      await assert.rejects(collection.switchTo("same", request), {code: "AMBIGUOUS_GRAPH"});
      fail = true;
      await assert.rejects(collection.switchTo("g2", request));
      assert.equal(collection.list().find(g => g.active).id, "g1");
      fail = false;
      await collection.switchTo("g2", request);
      assert.equal(collection.list().find(g => g.active).id, "g2");
    });

test(
    "R10 both old versions restore, unchanged sources are written zero times on pan and quota clears obsolete archive",
    () => {
      const writes = [];
      let quota = false;
      const storage = {
        getItem(k) {
          return this[k] || null;
        },
        setItem(k, v) {
          if (quota)
            throw Error("quota");
          writes.push(k);
          this[k] = v;
        },
        removeItem(k) {
          delete this[k];
        }
      };
      const archive = createAigCollectionStorage(() => storage);
      for (const version of [1, 2]) {
        storage.setItem("ngb.domain-workspace.v1", JSON.stringify({
          kind: "domain-workspace",
          version,
          normalizationVersion: 1,
          domainId: "aig",
          source: {name: "legacy", text: "legacy"}
        }));
        assert.equal(archive.load().entries.length, 1);
      }
      const collection = createAigCollection({render() {}, activate() {}, validate() {}});
      collection.commit({name: "base", text: "one"});
      const request = {signal: new AbortController().signal};
      return collection.add([{name: "eco", text: "two"}], request).then(() => {
        collection.save({selectedId: "n0"}, archive);
        writes.length = 0;
        collection.save({selectedId: "n0", viewport: {scale: 2}}, archive);
        assert.equal(writes.filter(k => k.startsWith("ngb.aig-source.")).length, 0);
        assert.equal(archive.load().entries.length, 2);
        quota = true;
        assert.throws(() => collection.save({}, archive), /quota/);
        assert.equal(archive.load(), null);
        assert.equal(collection.list().length, 2);
      });
    });

test("R05 file import detects truncation and same-size regeneration between real reads", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ngb-changing-input-"));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, "changing.v");
  const probe = await open(path, "w");
  const handleType = Object.getPrototypeOf(probe);
  await probe.close();
  const read = handleType.read;
  let regenerate;
  t.mock.method(handleType, "read", async function(buffer, offset, length, ...rest) {
    if (!regenerate) return read.call(this, buffer, offset, length, ...rest);
    const mutate = regenerate;
    regenerate = undefined;
    const part = await read.call(this, buffer, offset, Math.min(length, 3), ...rest);
    await mutate();
    return part;
  });
  const files = await createWorkbenchFiles([dir], () => false);
  const errors = [];
  const broker = createBroker({files, log: {error: (...fields) => errors.push(fields)}});
  t.after(broker.close);
  const page = await broker.handle({version:1, op:"join", token:broker.pair,fileIr:1}, false);
  for (const [id, replacement] of [["truncate", "x"], ["rewrite", "new-text"]]) {
    await writeFile(path, "original");
    await utimes(path, new Date(0), new Date(0));
    regenerate = () => writeFile(path, replacement);
    const receipt = await broker.handle({version:1, op:"command", id, argv:["design","open",path]}, true);
    assert.equal(receipt.status, "queued");
    const send = (op, fields = {}) => broker.handle({version:1, ...page, op, id, ...fields}, false);
    assert.equal((await send("poll")).job.id, id);
    const inputId = (await send("inputs")).files[0].source.id;
    assert.ok((await send("grant")).granted);
    await assert.rejects(async () => {
      while ((await send("input-ir", {inputId, index:0})).pending) { /* await the first frame */ }
    }, {code:"FILE_CHANGED"});
    await send("ack", {error:{code:"FILE_CHANGED", message:"File changed"}});
    assert.equal((await broker.handle({version:1, op:"poll", ...page}, false)).job, undefined);
    const scope = errors.filter(([, , details]) => details.requestId === id);
    assert.equal(scope.length, 1);
    assert.equal(scope[0][1].code, "FILE_CHANGED");
    assert.deepEqual(scope[0][2], {requestId:id, page:page.page, operation:"input-ir",fileName:"changing.v",code:"FILE_CHANGED"});
    assert.equal((await files.read(path, true)).text, replacement);
  }
  await writeFile(path, "");
  assert.equal((await files.read(path, true)).text, "");
});

test("R11/R13 bounded listing, root and private-file checks, safe server export", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ngb-files-"));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const roots = [join(dir, "one"), join(dir, "two")];
  await Promise.all(roots.map(p => mkdir(p)));
  const hidden = join(roots[0], "state");
  await writeFile(hidden, "private");
  const files = await createWorkbenchFiles(roots, p => p === hidden);
  await Promise.all(Array.from({length: 103}, (_, i) => writeFile(join(roots[1], "match-" + i), "data")));
  const page = await files.list(roots[1], "match", 2);
  assert.equal(page.entries.length, 3);
  assert.equal(page.total, 103);
  assert.deepEqual((await files.list(roots[0], "", 1)).entries, []);
  await assert.rejects(files.read(hidden, true), {code: "ACCESS_DENIED"});
  await assert.rejects(files.list(dir, "", 1), {code: "ACCESS_DENIED"});
  if (process.platform !== "win32") {
    await symlink(dir, join(roots[0], "outside"));
    await assert.rejects(
        files.read(join(roots[0], "outside", "one", "state"), true), {code: "ACCESS_DENIED"});
  }
  const target = join(roots[0], "out.svg");
  await files.output(target, "<svg/>", false);
  await assert.rejects(files.output(target, "other", false), {code: "EEXIST"});
  await assert.rejects(files.output(target, {}, true));
  assert.equal(await readFile(target, "utf8"), "<svg/>");
  assert.equal((await readdir(roots[0])).filter(n => n.startsWith(".ngb-export-")).length, 0);
  await files.output(target, "<svg id='new'/>", true);
  assert.ok((await stat(target)).size > 6);
});
