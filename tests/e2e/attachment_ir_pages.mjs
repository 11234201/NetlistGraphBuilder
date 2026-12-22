import assert from "node:assert/strict";

// NGB_TEST_ATTACHMENT_IR=1 selects this scenario on local and SSH runners.
const marker = "discarded_attachment_source_327";
const timing = (pin, slack) => "@module top\npoint at rt slack\ngate/" + pin + " 0.25 " + (0.25 + slack) + " " + slack;
const config = cell => JSON.stringify({kind:"netlist-cell-config", version:1,
  cells:{[cell]:{gateKind:"BUF", pins:{X:"input", Y:"output"}}}});

export async function prepareAttachmentFiles(put) {
  const netlist = await put("top.v", "// " + marker + "\nmodule top(input x,output z); USER gate(.X(x),.Y(z)); endmodule");
  const initial = await put("startup.rpt", timing("X", 0.125));
  const cells = await put("startup.json", config("USER"));
  return {
    netlist, args:["--netlist", netlist, "--module", "top", "--timing", initial, "--cell-config", cells, "--focus", "gate"],
    a:await put("a.timing", timing("X", -0.125)),
    b:await put("b.sta", timing("X", 0.25)),
    extra:await put("extra.log", timing("Y", -0.375)),
    golden:await put("view.json", JSON.stringify({kind:"netlist-layout-golden", version:3, moduleName:"top",
      nodes:[{id:"cell:gate", x:25, y:-50, width:60, height:100}]})),
    cells:await put("extra.json", config("EXTRA")),
    json:await put("slack.json", JSON.stringify({module:"top", points:{"gate/X":{slack:-0.5}}})),
    bad:await put("broken.json", "{")
  };
}

function monitor(context, check) {
  const pending = [];
  const leaked = text => text.includes(marker) || text.includes("module top(") || text.includes("point at rt slack") ||
    text.includes('{"kind":"netlist-') || text.includes('{"module":"top","points"');
  context.on("request", request => {
    if (request.method() !== "POST") return;
    if (request.url().endsWith("/__ngb/workbench") && request.postDataJSON().op === "input-chunk") check.raw++;
    if (leaked(request.postData() || "")) check.uploads++;
  });
  context.on("response", response => {
    const request = response.request();
    if (request.method() !== "POST" || !request.url().endsWith("/__ngb/workbench")) return;
    const {op} = request.postDataJSON();
    if (!["inputs","input-ir","startup-open","startup-ir","startup-close"].includes(op)) return;
    pending.push(response.json().then(packet => {
      if (leaked(JSON.stringify(packet).replaceAll('\\"','"'))) check.leaked++;
      if (op === "startup-open") check.opens++;
      if (op === "startup-close") check.closes++;
      if (packet.inputs || packet.files) {
        for (const file of Object.values(packet.inputs || packet.files)) {
          if (Object.hasOwn(file, "text") || file.source?.version !== 1 || !file.source.kind) check.raw++;
        }
      }
      if (packet.frame?.done) {
        const counts = op === "startup-ir" ? check.startup : check.commands;
        counts[packet.frame.kind] = (counts[packet.frame.kind] || 0) + 1;
      }
      if (packet.error?.inputDiagnostic?.stack) check.diagnostics++;
    }).catch(() => { check.unreadable = true; }));
  });
  return () => Promise.all(pending);
}

export async function verifyAttachmentPages({context, url, pairUrl, report, command, files}) {
  report.phase = "startup authorization";
  const check = report.attachments = {opens:0, closes:0, raw:0, uploads:0, leaked:0, startup:{}, commands:{}, diagnostics:0};
  const {origin, searchParams, hash} = new URL(url);
  assert.equal(searchParams.get("startup"), "1");
  assert.ok(new URLSearchParams(hash.slice(1)).get("startupIr")?.length >= 16);
  assert.ok(pairUrl.startsWith(url + "&ngb="));
  const pair = new URLSearchParams(new URL(pairUrl).hash.slice(1)).get("ngb");
  assert.ok(pair && !hash.includes(pair));
  for (const path of ["/__ngb_startup__.json", "/__ngb_startup_target__.json"]) {
    const bare = await context.request.get(origin + path);
    assert.ok(bare.ok() && JSON.stringify(await bare.json()) === '{"version":2}');
  }
  const denied = await context.request.post(origin + "/__ngb/workbench", {
    headers:{Origin:origin}, data:{version:1, op:"startup-open", startupIr:1, token:pair}
  });
  assert.equal(denied.status(), 403);
  assert.equal((await denied.json()).error.code, "ACCESS_DENIED");
  const drain = monitor(context, check);
  async function assertReady(page) {
    await page.waitForFunction(() => window.__NGB_STARTUP_READY__?.module === "top");
    assert.deepEqual(await page.evaluate(() => window.startupEvents), [["top", "gate"]]);
  }
  async function open(link) {
    const page = await context.newPage();
    page.on("pageerror", () => { check.pageError = true; });
    await page.addInitScript(() => {
      window.startupEvents = [];
      window.addEventListener("ngb-startup-ready", ({detail}) => window.startupEvents.push([detail.module, detail.focus]));
    });
    await page.goto(link);
    await assertReady(page);
    await page.locator('#schematicMount [data-node-id="cell:gate"]').first().waitFor();
    assert.ok(!page.url().includes("startupIr="));
    return page;
  }
  report.phase = "standalone startup";
  const standalone = await open(url);
  assert.equal(await standalone.locator("#remotePageLabel").isVisible(), false);
  await drain();
  await standalone.close();

  async function identity(page) {
    await page.locator("#remotePageLabel").waitFor({state:"visible"});
    assert.ok(!new URL(page.url()).hash);
    return page.evaluate(() => JSON.parse(sessionStorage.getItem("ngb.remote.page")).page);
  }
  async function paired() {
    const page = await open(pairUrl);
    const id = await identity(page);
    async function issue(expected, ...args) {
      const reply = await command({page, id}, ...args);
      check.last = {command:args.slice(0, 2).join(" "), status:reply.status, code:reply.error?.code};
      assert.equal(reply.status, expected);
      assert.equal(reply.page, id);
      return reply.result;
    }
    return {page, id, issue, ok:(...args) => issue("committed", ...args)};
  }
  async function slack(tab, pin, value) {
    const rows = await tab.ok("timing", "show", "gate/" + pin);
    assert.deepEqual(rows.map(row => row.slack), [value]);
  }
  async function initial(tab) {
    assert.equal((await tab.ok("design", "info")).moduleName, "top");
    assert.equal((await tab.ok("cell-config", "show", "USER")).saved?.gateKind, "BUF");
    await slack(tab, "X", 0.125);
  }
  report.phase = "paired startup";
  const [a,b] = await Promise.all([paired(), paired()]);
  assert.notEqual(a.id, b.id);
  await Promise.all([initial(a), initial(b)]);
  report.phase = "timing open and add";
  await Promise.all([a.ok("timing", "open", files.a), b.ok("timing", "open", files.b)]);
  await a.ok("timing", "add", files.extra);
  await slack(a, "X", -0.125);
  await slack(a, "Y", -0.375);
  await slack(b, "X", 0.25);
  report.phase = "paired reload";
  await drain();
  await a.page.reload();
  assert.equal(await identity(a.page), a.id);
  await assertReady(a.page);
  await initial(a);
  await slack(b, "X", 0.25);
  report.phase = "golden and cell configuration";
  await a.ok("golden", "load", files.golden);
  await a.ok("cell-config", "import", files.cells);
  await a.issue("failed", "golden", "load", files.bad);
  await a.issue("failed", "cell-config", "import", files.bad);
  assert.equal((await a.ok("cell-config", "show", "EXTRA")).saved?.gateKind, "BUF");
  await initial(a);
  report.phase = "mixed JSON failure";
  // An unidentified input requires a design in the same batch for attachments.
  const mixed = await a.issue("partial", "files", "import", files.bad, files.json, files.netlist);
  assert.deepEqual(mixed.files.map(file => file.status), ["failed", "committed", "committed"]);
  assert.equal(mixed.files[1].kind, "timing");
  await a.issue("failed", "timing", "open", files.bad);
  await slack(a, "X", -0.5);
  await slack(b, "X", 0.25);
  await drain();
  await a.page.close();
  await b.ok("timing", "add", files.extra);
  await slack(b, "X", 0.25);
  await slack(b, "Y", -0.375);
  report.phase = "verify transport";
  await drain();
  assert.ok(!check.pageError && !check.unreadable);
  assert.deepEqual([check.raw,check.uploads,check.leaked], [0,0,0]);
  assert.deepEqual([check.opens,check.closes], [4,4]);
  assert.deepEqual(check.startup, {netlist:4, timing:4, "cell-config":4});
  assert.deepEqual(check.commands, {netlist:1, timing:4, golden:1, "cell-config":1, auto:1});
  assert.ok(check.diagnostics >= 4);
  await b.page.close();
  delete check.last;
  report.phase = "attachments passed";
}
