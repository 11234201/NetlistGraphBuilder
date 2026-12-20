import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
const archive = page => page.evaluate(() => JSON.parse(sessionStorage.getItem("ngb.aig-collection.v1")));
const click = (page, selector) => page.locator(selector).evaluate(node => node.click());
const active = (page, id) => page.waitForFunction(id => document.querySelector("#aigGraphSelect").value === id, id);
const status = (page, text) => page.locator("#statusBar").filter({ hasText: text }).waitFor();

async function logs(page, message, code) {
  if (!await page.locator("#processLogDrawer").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const entry = page.locator("#processLogList .level-error, #processLogList .level-warning").filter({ hasText: message }).first();
  await entry.locator("summary").click();
  assert.ok((await entry.locator("pre").innerText()).includes(code));
  const ready = page.waitForEvent("download");
  await click(page, "#exportProcessLogButton");
  const text = await readFile(await (await ready).path(), "utf8");
  await click(page, "#closeProcessLogButton");
  return text.trim().split(/\r?\n/).map(JSON.parse);
}

const action = (page, id, name) => page.locator(`#aigGraphsList [data-graph-id="${id}"]`).getByRole("button", { name, exact: true });
const source = (page, id) => page.evaluate(id => JSON.parse(sessionStorage.getItem("ngb.aig-source." + id)), id);
const idle = page => page.waitForFunction(() => document.querySelector("#cancelDomainImportButton").hidden);
async function checkHandoff(page) {
  await page.evaluate(() => { window.failReplacement = true; });
  await click(page, "#aigManageGraphs");
  await action(page, "g1", "Remove").click();
  await action(page, "g1", "Confirm removal").click();
  await status(page, "second.blif: Injected activation failure");
  await click(page, "#aigManageGraphs");
  await action(page, "g2", "Search-first").waitFor();
  await click(page, "#aigGraphsDialog header button");
  const rows = await logs(page, "Injected activation failure", "aig.collection.remove");
  const failures = rows.filter(row => row.details?.operation === "aig.collection.remove");
  assert.equal(failures.length, 1);
  const [details] = failures.map(row => row.details);
  assert.deepEqual([details.graphId, details.removeGraphId, details.activationGraphId, details.retainedGraphId],
    ["g2", "g1", "g2", "g1"]);
  assert.ok(details.documentId && details.sessionId && details.jobId && details.error.stack);
  const select = page.locator("#aigGraphSelect");
  for (const method of ["replaceChildren", "querySelectorAll", "innerHTML"]) {
    await page.evaluate(method => {
      const mount = document.querySelector("#schematicMount"), host = document.querySelector("#domainNavigator");
      const fail = () => { throw new Error("Injected " + method); };
      if (method === "innerHTML") {
        Object.defineProperty(host, method, { configurable: true, set() { delete this[method]; fail(); } });
      } else {
        const original = mount[method];
        mount[method] = function(...args) {
          if (method !== "querySelectorAll" || args[0] === "[data-domain-object]") { delete this[method]; fail(); }
          return original.apply(this, args);
        };
      }
    }, method);
    await select.selectOption("g2");
    await status(page, "Injected " + method);
    const logsAfter = await logs(page, "Injected " + method, "aig.collection.select");
    assert.equal(logsAfter.filter(row => row.details?.error?.message === "Injected " + method).length, 1);
    await active(page, "g1");
    const nodes = page.locator("#schematicMount [data-aig-node]");
    assert.equal(await nodes.count(), 8);
    await click(page, "#fitButton");
    await nodes.first().press("Enter");
    const stored = await archive(page);
    assert.equal(stored.activeId, "g1");
    assert.equal(stored.records[0].view.selectedId, await nodes.first().getAttribute("data-aig-node"));
    await select.selectOption("g2");
    await active(page, "g2");
    assert.equal(await nodes.count(), 4);
    await select.selectOption("g1");
    await active(page, "g1");
  }
  await select.evaluate(node => {
    node.replaceChildren = function() { delete this.replaceChildren; throw new Error("Injected selector"); };
  });
  await select.selectOption("g2");
  await active(page, "g2");
  await status(page, "Loaded second.blif");
  assert.equal((await archive(page)).activeId, "g2");
  const warnings = (await logs(page, "Graph selector restored", "aig.collection.selector-failed"))
    .filter(row => row.details?.operation === "aig.collection.selector");
  assert.equal(warnings.length, 1);
  const warning = warnings[0].details;
  assert.deepEqual([warning.graphId, warning.recovery, warning.error.message], ["g2", "repainted", "Injected selector"]);
  assert.ok(warning.documentId && warning.sessionId && warning.error.stack);
  await select.selectOption("g1");
  await active(page, "g1");
}

async function checkHistory(page) {
  const wheel = async button => {
    await click(page, "#fitButton");
    const painted = await page.evaluate(async button => {
      const canvas = document.querySelector("#canvas"), box = canvas.getBoundingClientRect();
      canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, clientX: box.x + 150,
        clientY: box.y + 70, bubbles: true, cancelable: true }));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const value = document.querySelector("#schematicMount .schematic-content").getAttribute("transform");
      document.querySelector(button).click();
      return value;
    }, button);
    await idle(page);
    assert.match(painted, /scale\(1\.12/);
    return painted;
  };
  const restore = async (button, expected) => {
    await click(page, button);
    await idle(page);
    const transform = await page.locator("#schematicMount .schematic-content").getAttribute("transform");
    const numbers = value => value.match(/[-.\d]+/g).map(n => Number(n).toFixed(7));
    assert.deepEqual(numbers(transform), numbers(expected));
  };
  const initial = await wheel("#focusedViewButton");
  await restore("#moduleBackButton", initial);
  await click(page, "#moduleForwardButton");
  await idle(page);
  const focused = await wheel("#moduleBackButton");
  await restore("#moduleForwardButton", focused);
  await restore("#moduleBackButton", initial);
}

async function checkRecovery(page, level) {
  await page.locator("#levelInput").setInputFiles(level);
  await status(page, "aig_mapped_names.level");
  const original = (await archive(page)).records[0].levelIdentity;
  assert.equal(original.version, 1);
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("injectDamage")) return;
    sessionStorage.removeItem("injectDamage");
    const saved = JSON.parse(sessionStorage.getItem("ngb.aig-collection.v1"));
    saved.records[1].view.panels = { navigator: { tab: "objects", query: { toString: 1 }, sort: "fanout" } };
    sessionStorage.setItem("ngb.aig-collection.v1", JSON.stringify(saved));
    const damaged = JSON.parse(sessionStorage.getItem("ngb.aig-source.g1"));
    damaged.levelFile.text = damaged.levelFile.text.replace("n0     3", "n0     9");
    sessionStorage.setItem("ngb.aig-source.g1", JSON.stringify(damaged));
  });
  await page.evaluate(() => sessionStorage.setItem("injectDamage", "1"));
  await page.reload();
  await page.locator("#aigArchiveNotice").filter({ hasText: "Unverified levels" }).waitFor();
  await click(page, "[data-aig-recover]");
  await action(page, "g1", "Open without levels").click();
  await action(page, "g1", "Keep levels").click();
  assert.match((await source(page, "g1")).levelFile.text, /n0     9/);
  await action(page, "g2", "Open").click();
  await active(page, "g2");
  const saved = await archive(page);
  assert.deepEqual(saved.records[0].levelIdentity, original);
  assert.match((await source(page, "g1")).levelFile.text, /n0     9/);
  const { tab, query, sort } = saved.records[1].view.panels.navigator;
  assert.deepEqual([tab, query, sort], ["objects", "", "fanout"]);
  const warnings = await logs(page, "Invalid AIG panel preferences", "aig.panels.invalid");
  const panelWarnings = warnings.filter(row => row.details?.code === "aig.panels.invalid");
  assert.equal(panelWarnings.length, 1);
  assert.deepEqual(panelWarnings[0].details.fields, ["navigator.query"]);
  assert.equal(warnings.filter(row => row.details?.code === "aig.level-mismatch").length, 1);
  await click(page, "#aigManageGraphs");
  await action(page, "g1", "Open without levels").click();
  await action(page, "g1", "Discard levels and open in Search-first").click();
  await active(page, "g1");
  await status(page, "Search-first");
  assert.equal((await source(page, "g1")).levelFile, undefined);
  assert.equal((await archive(page)).records[0].levelIdentity, null);
  await page.locator("#levelInput").setInputFiles(level);
  await status(page, "aig_mapped_names.level");
  assert.deepEqual((await archive(page)).records[0].levelIdentity, original);
}

async function checkQuota(page, sample, level) {
  await page.evaluate(sample => {
    const input = document.querySelector("#addAigInput"), transfer = new DataTransfer();
    transfer.items.add(new File(["#", "x".repeat(6 * 1024 * 1024), "\n", sample], "quota.blif"));
    input.files = transfer.files;
    input.dispatchEvent(new Event("change"));
  }, sample);
  await status(page, "AIG graphs: 3");
  assert.equal(await archive(page), null);
  const rows = await logs(page, "Workspace could not be saved", "aig.workspace.save.failed");
  const failures = rows.filter(row => row.details?.operation === "aig.workspace.save");
  assert.equal(failures.length, 1);
  const { graphId, failedRecordId, activeGraphId, stage, error } = failures[0].details;
  assert.deepEqual([graphId, failedRecordId, activeGraphId, stage], ["g3", "g3", "g1", "source"]);
  assert.ok(error.stack);
  await click(page, "[data-aig-retry-save]");
  await click(page, "#aigManageGraphs");
  assert.match(await page.locator("#aigGraphsSummary").innerText(), /No graphs saved/);
  const levelText = await readFile(level, "utf8");
  for (const [name, expected] of [["Download AIG", sample], ["Download Level", levelText]]) {
    const ready = page.waitForEvent("download");
    await action(page, "g1", name).click();
    assert.equal(await readFile(await (await ready).path(), "utf8"), expected);
  }
  await page.evaluate(() => {
    const original = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function() {
      HTMLAnchorElement.prototype.click = original;
      throw new Error("Injected save failure");
    };
  });
  await action(page, "g1", "Download Level").click();
  await action(page, "g3", "Remove").click();
  await action(page, "g3", "Confirm removal").click();
  await status(page, "Removed g3");
  const after = await logs(page, "Injected save failure", "aig.collection.download");
  assert.equal(after.filter(row => row.details?.operation === "aig.workspace.save").length, 1);
  assert.equal(after.find(row => row.details?.operation === "aig.collection.download").details.graphId, "g1");
  assert.deepEqual((await archive(page)).records.map(record => record.id), ["g1", "g2"]);
  await page.reload();
  await active(page, "g1");
  assert.equal((await source(page, "g1")).levelFile.text, levelText);
}

async function checkDrop(page, sample, level) {
  const drop = async files => {
    await page.evaluate(files => {
      const transfer = new DataTransfer();
      for (const [name, text] of files) transfer.items.add(new File([text], name));
      window.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
    }, files);
    await page.locator("#aigDropDialog").waitFor();
  };
  const choice = value => page.locator(`#aigDropDialog button[value="${value}"]`);
  const incoming = [["batchA.blif", sample], ["batchB.blif", sample]];
  await drop(incoming);
  await choice("cancel").click();
  await status(page, "2 cancelled");
  assert.deepEqual((await archive(page)).records.map(record => record.id), ["g1", "g2"]);
  assert.equal(await page.evaluate(() => window.reads.includes("batchA.blif")), false);
  const previous = await source(page, "g1");
  await drop([["bad.v", "module ; endmodule"], incoming[0]]);
  assert.ok(await choice("append").isHidden());
  await choice("cancel").click();
  await status(page, "2 cancelled");
  assert.deepEqual(await source(page, "g1"), previous);
  assert.deepEqual((await archive(page)).records.map(record => record.id), ["g1", "g2"]);
  assert.equal(await page.evaluate(() => window.reads.includes("bad.v") || window.reads.includes("batchA.blif")), false);
  await drop([incoming[0], ["batchA.level", await readFile(level, "utf8")], ["invalid.blif", ".model bad\n.unknown"]]);
  await choice("append").click();
  await status(page, "Imported 2/3");
  const added = await archive(page);
  assert.equal(added.activeId, "g1");
  assert.equal(added.records.length, 3);
  assert.equal((await source(page, added.records[2].id)).levelFile.name, "batchA.level");
  await drop(incoming);
  await choice("replace").click();
  await status(page, "Imported 2/2");
  const replaced = await archive(page);
  assert.deepEqual(replaced.records.map(record => record.identity.name), ["batchA.blif", "batchB.blif"]);
  assert.equal(await source(page, "g1"), null);
  // Fill the dormant slots without a large set of independent parses.
  await page.addInitScript(() => {
    const saved = JSON.parse(sessionStorage.getItem("ngb.aig-collection.v1"));
    const row = saved.records.at(-1);
    const text = sessionStorage.getItem("ngb.aig-source." + row.id);
    while (saved.records.length < 64) {
      const id = "g" + ++saved.serial;
      sessionStorage.setItem("ngb.aig-source." + id, text);
      saved.records.push({ ...row, id });
    }
    sessionStorage.setItem("ngb.aig-collection.v1", JSON.stringify(saved));
  });
  await page.reload();
  await active(page, replaced.activeId);
  await drop(incoming);
  assert.ok(await choice("append").isDisabled());
  await page.keyboard.press("Escape");
  await status(page, "2 cancelled");
  assert.equal((await archive(page)).records.length, 64);
}

export async function checkAigArchive(browser, url, sample, level) {
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, acceptDownloads: true });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    window.parsers = [];
    window.reads = [];
    const read = File.prototype.text;
    File.prototype.text = function() { window.reads.push(this.name); return read.call(this); };
    window.Worker = new Proxy(window.Worker, { construct(target, args) {
      const worker = Reflect.construct(target, args);
      const send = worker.postMessage.bind(worker);
      if (String(args[0]).includes("graphviz_worker.js")) worker.postMessage = (...values) => {
        if (window.failReplacement) { window.failReplacement = false; throw new Error("Injected activation failure"); }
        send(...values);
      };
      if (String(args[0]).includes("/aig/parse_worker.js")) worker.postMessage = (message, ...rest) => {
        window.parsers.push(message.request.name);
        return send(message, ...rest);
      };
      return worker;
    } });
  });
  try {
    await page.goto(url);
    await page.locator("#schematicMount svg").waitFor();
    const aag = await readFile(new URL("../fixtures/aig/shared_cone_reference.aag", import.meta.url), "utf8");
    const previous = await page.locator("#schematicMount").innerText();
    for (const ext of ["log", "rpt", "timing", "sta", "txt"]) {
      const name = "design." + ext;
      if (ext === "txt") await page.locator("#timingInput").setInputFiles(file(name, aag));
      else await page.evaluate(({ name, aag }) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([aag], name));
        window.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
      }, { name, aag });
      await status(page, "Load failed " + name);
    }
    await click(page, "#pasteTimingButton");
    await page.locator("#netlistTextInput").fill(aag);
    await page.locator("[data-text-submit]").click();
    await page.locator("[data-text-status]").filter({ hasText: "AIGER" }).waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#schematicMount").innerText(), previous);
    const records = await logs(page, "AIGER", "aig.unsupported-aiger");
    const blocked = records.filter(row => row.details?.code === "aig.unsupported-aiger");
    assert.equal(blocked.length, 6);
    assert.ok(blocked.every(({ details }) => details.documentId && details.error.stack &&
      details.operation === "timing.import" && details.recovery === "retained-previous-view"));
    await page.evaluate(() => {
      const input = document.querySelector("#fileInput"), transfer = new DataTransfer();
      transfer.items.add(new File(["#".repeat(49 * 1024 * 1024)], "huge.blif"));
      input.files = transfer.files;
      input.dispatchEvent(new Event("change"));
    });
    await status(page, "16 MiB");
    assert.equal(await page.evaluate(() => window.reads.includes("huge.blif")), false);
    assert.deepEqual(await page.evaluate(() => window.parsers), []);
    const first = file("first.blif", sample), second = file("second.blif", ".model abc\n.inputs a b\n.outputs y\n.names a b y\n11 1\n.end\n");
    await page.locator("#addAigInput").setInputFiles([first, file("bad.blif", ".model bad\n.unknown")]);
    await status(page, "bad.blif");
    assert.equal(await archive(page), null);
    await page.evaluate(() => { window.parsers.length = 0; });
    await page.locator("#addAigInput").setInputFiles([first, second]);
    await active(page, "g1");
    assert.deepEqual(await page.evaluate(() => window.parsers.sort()), ["first.blif", "second.blif"]);
    assert.equal((await archive(page)).records.length, 2);
    await checkHandoff(page);
    await checkHistory(page);
    await checkRecovery(page, level);
    await checkQuota(page, sample, level);
    await checkDrop(page, sample, level);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ status: "passed", cases: ["AIGER timing", "input size", "initial Add",
      "activation failure", "reversible commit", "wheel history", "invalid panels", "Level identity",
      "quota and downloads", "drop choices"] }));
  } finally { await page.close(); }
}
