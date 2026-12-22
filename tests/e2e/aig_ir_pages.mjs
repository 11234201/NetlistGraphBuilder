import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const marker = "discarded_server_graph_comment_202612";
const local = "local_only_graph_comment_307";
const sample = name => readFile(new URL("../fixtures/aig/" + name, import.meta.url), "utf8");

function monitor(context, check) {
  const pending = [];
  context.on("request", request => {
    if (request.method() !== "POST") return;
    if (request.postData()?.includes(local)) check.uploads++;
    if (request.url().endsWith("/__ngb/workbench") && request.postDataJSON().op === "input-chunk") check.raw++;
  });
  context.on("response", response => {
    const request = response.request();
    if (request.method() !== "POST" || !request.url().endsWith("/__ngb/workbench")) return;
    const {op} = request.postDataJSON();
    if (!["inputs","input-ir","restore-open","restore-ir","restore-close"].includes(op)) return;
    pending.push(response.json().then(packet => {
      const content = JSON.stringify(packet);
      if ([marker, ".model ci_metadata", "digraph network {", "ci,oldCiLv,newCiLv"].some(key => content.includes(key))) check.leaked++;
      for (const file of packet.files || (packet.file ? [packet.file] : []))
        if (!file.error && (Object.hasOwn(file, "text") || !file.source?.serverRef)) check.raw++;
      if (op === "restore-open") check.restores++;
      if (op === "restore-close") check.closes++;
      if (packet.frame?.done) check.frames[packet.frame.kind] = (check.frames[packet.frame.kind] || 0) + 1;
      if (packet.error?.inputDiagnostic?.stack) check.diagnostics++;
    }).catch(() => { check.unreadable = true; }));
  });
  return () => Promise.all(pending);
}

export async function verifyAigPages({context, url, command, put, report}) {
  const check = report.aig = { frames:{}, raw:0, uploads:0, leaked:0, restores:0, closes:0, diagnostics:0 };
  const drain = monitor(context, check);
  report.phase = "AIG fixtures";
  const write = (name, text) => put(name, "# " + marker + "\n" + text);
  const graph = await write("ci_metadata.blif", await sample("ci_metadata.blif"));
  const csv = await write("ci_metadata.csv", await sample("ci_metadata.csv"));
  const dot = await write("network.dot", await sample("shared_cone.dot"));
  const blif = await write("shared_cone.blif", await sample("shared_cone.blif"));
  const level = await write("network.level", '"point","at_level","rt_level"\na,8,6');
  const badGraph = await write("broken.blif", ".model broken\n.inputs a");
  const badLevel = await write("unknown.level", "unknown_input 2");
  const aiger = await sample("shared_cone_reference.aag");
  const unsupported = await put("graph.aag", aiger);
  const disguised = await put("wrong.timing", aiger);
  async function open() {
    const page = await context.newPage();
    page.on("pageerror", () => { check.pageError = true; });
    const ready = async () => {
      await page.locator("#remotePageLabel").waitFor();
      return page.evaluate(() => JSON.parse(sessionStorage.getItem("ngb.remote.page")).page);
    };
    await page.goto(url);
    const id = await ready();
    async function issue(status, ...args) {
      const result = await command({page,id}, ...args);
      check.last = {command:args.slice(0,2).join(" "), status:result.status, code:result.error?.code};
      assert.equal(result.status, status, JSON.stringify(check.last));
      assert.equal(result.page, id);
      return result.error ?? result.result;
    }
    const ok = (...args) => issue("committed", ...args);
    return {page, id, issue, ok, fail:(...args) => issue("failed", ...args),
      list:() => ok("module", "list"), select:key => ok("module","open",key),
      analysis:async key => (await ok("inspect","show",key,"--tab","analysis")).analysis,
      async reload() { await drain(); await page.reload(); assert.equal(await ready(), id); await drain(); }};
  }
  report.phase = "AIG reversed pairs and independent page";
  const [a,b] = await Promise.all([open(), open()]);
  assert.notEqual(a.id, b.id);
  const [pair] = await Promise.all([a.ok("files","import",csv, dot, graph, level), b.ok("aig","open",blif)]);
  assert.deepEqual(pair.files.map(row => row.kind), ["level","aig","aig","level"]);
  assert.ok(pair.files.every(row => row.status === "committed"));
  const [network, ci] = await a.list();
  assert.deepEqual([network.name,network.levelFileName,ci.name,ci.levelFileName],
    ["network.dot","network.level","ci_metadata.blif","ci_metadata.csv"]);
  assert.equal(network.active, true);
  assert.deepEqual((await a.analysis("a")).levelReport, {at:8, rt:6, slack:-2, slackDerived:true});
  await a.select(ci.id);
  const levels = [];
  for (const sourceId of ["n10","x20","mapped_ci","clk","gate40","po0"]) {
    const key = sourceId === "n10" ? JSON.stringify({sourceId}) : sourceId;
    levels.push((await a.analysis(key)).topologyLevel);
  }
  assert.deepEqual(levels, [5,3,2,0,6,7]);
  await a.ok("selection","set","x20");
  await a.page.locator('[data-aig-inspector-tab="analysis"]').click();
  await a.page.locator("[data-aig-ci-input] tbody").filter({hasText:"1.20"}).waitFor();
  const peer = await b.list();
  assert.equal(peer.length,1);
  assert.equal(peer[0].name,"shared_cone.blif");
  report.phase = "AIG failure isolation";
  assert.equal((await a.fail("aig","open",unsupported)).code, "aig.unsupported-aiger");
  const hidden = await a.fail("files","import",disguised);
  assert.equal(hidden.files[0].error.code, "aig.unsupported-aiger");
  const statuses = receipt => receipt.files.map(row => row.status);
  assert.deepEqual(statuses(await a.fail("files","import",dot,csv)), ["uncommitted","failed"]);
  assert.equal((await a.fail("files","import",dot,graph,badLevel)).code, "AMBIGUOUS_LEVEL_TARGET");
  assert.deepEqual(statuses(await a.fail("aig","add",blif,badGraph)), ["uncommitted","failed"]);
  assert.equal((await a.fail("level","open",badLevel)).code,"aig.level-unknown-point");
  assert.equal((await a.analysis("po0")).topologyLevel,7);
  assert.equal((await a.list()).length,2);
  report.phase = "AIG graph append and refresh";
  await a.ok("aig","add",blif);
  await a.ok("design","add",dot);
  const graphs = await a.list();
  assert.equal(graphs.length,4);
  assert.equal(graphs.find(row => row.active).id, ci.id);
  const archive = await a.page.evaluate(() => Object.keys(sessionStorage)
    .filter(key => key.startsWith("ngb.aig-source.")).map(key => JSON.parse(sessionStorage.getItem(key))));
  assert.equal(archive.length,4);
  for (const source of archive.flatMap(row => [row,row.levelFile].filter(Boolean))) {
    assert.ok(source.identity?.size && source.serverRef && !Object.hasOwn(source,"text") && !Object.hasOwn(source,"parsed"));
  }
  await a.reload();
  assert.deepEqual(await a.list(), graphs);
  assert.deepEqual([check.restores,check.closes], [6,6]);
  await a.select(network.id);
  assert.equal((await a.analysis("a")).topologyLevel,8);
  await a.page.locator('[data-aig-nav-tab="design"]').click();
  await a.page.locator("[data-aig-remove-level]").click();
  await a.page.locator("[data-aig-remove-level]").waitFor({state:"detached"});
  await a.ok("design","info"); // Publish the revision changed by the local Remove Level button.
  assert.equal((await a.analysis("a")).topologyLevel,0);
  await a.ok("level","open",level);
  assert.equal((await a.analysis("a")).topologyLevel,8);
  assert.equal(check.restores,6);
  assert.deepEqual(await b.list(),peer);
  report.phase = "local AIG with server levels";
  const text = "# " + local + "\n" + await sample("shared_cone.blif");
  await b.page.locator("#aigFileInput").setInputFiles({name:"local.blif",mimeType:"text/plain",buffer:Buffer.from(text)});
  await b.page.locator("#statusBar").filter({hasText:"Loaded local.blif"}).waitFor();
  // The file commit starts a second worker. Verify its result before replacing
  // the view or navigating away while the worker is still loading modules.
  async function checkAnalysis() {
    await b.page.locator('[data-aig-nav-tab="analysis"]').click();
    await b.page.locator('[data-aig-analysis-status="complete"]').waitFor();
  }
  await checkAnalysis();
  await b.ok("design","info");
  await b.ok("level","open",level);
  await checkAnalysis();
  await b.reload();
  assert.equal((await b.analysis("a")).topologyLevel,8);
  assert.equal(check.restores,7);
  report.phase = "AIG changed attachment and recovery";
  await write("network.level","a 9");
  await a.reload();
  await a.page.locator("#aigArchiveNotice").filter({hasText:"Unverified levels"}).waitFor();
  await a.page.locator("[data-aig-recover]").click();
  const row = a.page.locator('#aigGraphsList li[data-graph-id="' + network.id + '"]');
  assert.equal(await row.getByRole("button",{name:/Download/}).count(),0);
  await row.getByRole("button",{name:"Open without levels"}).click();
  await row.getByRole("button",{name:"Discard levels and open in Search-first"}).click();
  await a.page.locator("#statusBar").filter({hasText:"Loaded network.dot"}).waitFor();
  await a.ok("design","info");
  assert.equal((await a.analysis("a")).topologyLevel,0);
  await a.page.close();
  assert.equal((await b.analysis("a")).topologyLevel,8);
  report.phase = "AIG partial batch";
  const partial = await b.issue("partial","files","import",badLevel,blif,graph,csv);
  assert.deepEqual(statuses(partial),["failed","uncommitted","committed","committed"]);
  assert.equal((await b.analysis("po0")).topologyLevel,7);
  await drain();
  assert.ok(check.frames.aig && check.frames.auto && check.frames.level && check.diagnostics >= 2);
  assert.deepEqual([check.raw,check.leaked,check.uploads],[0,0,0]);
  assert.ok(!check.pageError && !check.unreadable);
  await b.page.close();
  delete check.last;
  report.phase = "AIG passed";
}
