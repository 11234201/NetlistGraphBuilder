import assert from "node:assert/strict";

const archive = "netlistGraphBuilder.session.v3";
const wireMarker = "discarded_server_comment_430";
const localMarker = "private_local_comment_351";

export async function verifyNetlistPages({context, url, command, put, report}) {
  const check = report.netlist = { raw:0, frames:0, restores:0, uploads:0, leaked:0, pages:[] };
  const pending = [];
  context.on("request", request => {
    if (request.method() === "POST" && request.postData().includes(localMarker)) check.uploads++;
  });
  context.on("response", response => {
    const request = response.request();
    if (request.method() !== "POST" || !request.url().endsWith("/__ngb/workbench")) return;
    const { op } = request.postDataJSON();
    if (op === "input-chunk") check.raw++;
    if (op === "restore-open") check.restores++;
    if (!["inputs", "input-ir", "restore-ir", "restore-open"].includes(op)) return;
    pending.push(response.json().then(packet => {
      const text = JSON.stringify(packet);
      if (text.includes(wireMarker) || text.includes("module chip(")) check.leaked++;
      if (packet.frame) check.frames++;
    }).catch(() => { check.unreadable = true; }));
  });
  const source = "/* " + wireMarker + " */ module chip(input x, output y); leaf left(.x(x),.y(y)); endmodule\n" +
    "module leaf(input x,output y); BUF first(.A(x),.Y(y)); endmodule\n";
  const file = await put("chip.v", source);
  const other = await put("peer.sv", "module peer(input x,output y); BUF keep(.A(x),.Y(y)); endmodule");
  const extra = await put("extra.v", "module extra(input c,output d); BUF end_gate(.A(c),.Y(d)); endmodule");
  async function open() {
    const page = await context.newPage();
    page.on("pageerror", () => { check.pageError = true; });
    await page.goto(url);
    const ready = async () => {
      await page.locator("#remotePageLabel").waitFor({state:"visible"});
      return page.evaluate(() => JSON.parse(sessionStorage.getItem("ngb.remote.page")).page);
    };
    const id = await ready();
    check.pages.push(id);
    return {page, id, async ok(...args) {
      const result = await command({page,id}, ...args);
      assert.equal(result.status, "committed", args.slice(0,2).join(" ") + " " + result.error?.code);
      assert.equal(result.page, id);
      return result.result;
    }, async reload() {
      await page.reload();
      assert.equal(await ready(), id);
    }};
  }
  report.phase = "netlist two tabs";
  const [a,b] = await Promise.all([open(),open()]);
  assert.notEqual(a.id,b.id);
  await Promise.all([a.ok("design","open",file),b.ok("files","import",file)]);
  const info = tab => tab.ok("design","info");
  assert.equal((await info(a)).moduleName,"chip");
  assert.equal((await info(b)).moduleName,"chip");
  await b.ok("selection","set","left");
  const peer = async () => [(await info(b)).moduleName,(await b.ok("selection","get")).selection?.name];
  assert.deepEqual(await peer(),["chip","left"]);
  report.phase = "append and compare";
  await a.ok("design","add",other);
  await a.ok("compare","enter");
  await a.ok("compare","module","A","chip");
  await a.ok("compare","module","B","leaf");
  await a.ok("compare","design","B",extra);
  const panes = async () => {
    await a.page.locator('#leftSchematicMount [data-node-id="cell:left"]').first().waitFor();
    await a.page.locator('#rightSchematicMount [data-node-id="cell:end_gate"]').first().waitFor();
  };
  await panes();
  assert.deepEqual(await peer(),["chip","left"]);
  const waitForSaved = (tab,n) => tab.page.waitForFunction(([key,n]) =>
    JSON.parse(sessionStorage.getItem(key))?.sourceFiles?.length === n, [archive,n]);
  await waitForSaved(a,3);
  const saved = await a.page.evaluate(key => JSON.parse(sessionStorage.getItem(key)),archive);
  assert.ok(saved.sourceFiles.every(input => input.serverRef && !Object.hasOwn(input,"text") && !input.parsed));
  assert.ok(!JSON.stringify(saved).includes(wireMarker));
  report.phase = "restore Compare";
  await a.reload();
  // Startup restores Single. The existing explicit offer resumes the pair.
  await a.page.locator("#fileMenu > summary").click();
  const resume = a.page.locator("#resumeCompareButton");
  await resume.waitFor();
  assert.match(await resume.innerText(), /chip.*extra/s);
  await resume.click();
  await panes();
  assert.deepEqual(await peer(),["chip","left"]);
  assert.equal(check.restores,3);
  report.phase = "local to server";
  const text = "/*" + localMarker + "*/ module local(input a, output z); BUF local_gate(.A(a),.Y(z)); endmodule";
  await b.page.locator("#fileInput").setInputFiles({ name:"local.v", mimeType:"text/plain", buffer:Buffer.from(text) });
  await b.page.locator('#schematicMount [data-node-id="cell:local_gate"]').first().waitFor();
  await info(b);
  await b.ok("design","add",other);
  await waitForSaved(b,2);
  await b.reload();
  assert.equal((await info(b)).moduleName,"local");
  assert.equal((await b.ok("module","list")).length,2);
  assert.equal(check.restores,4);
  await panes();
  report.phase = "changed server input";
  await put("chip.v",source.replace("left","late"));
  await a.reload();
  await a.page.locator("#statusBar").filter({hasText:"Saved session retained"}).waitFor();
  assert.deepEqual(await a.page.evaluate(key => JSON.parse(sessionStorage.getItem(key)).sourceFiles,archive),saved.sourceFiles);
  await a.page.close();
  assert.equal((await info(b)).moduleName,"local");
  await b.ok("design","open",extra);
  assert.equal((await info(b)).moduleName,"extra");
  await Promise.all(pending);
  assert.ok(check.frames >= 9);
  assert.deepEqual([check.raw,check.uploads,check.leaked],[0,0,0]);
  assert.ok(!check.pageError && !check.unreadable);
  await b.page.close();
  report.phase = "netlist passed";
}
