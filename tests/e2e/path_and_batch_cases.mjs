import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { importDesign } from "./inspector_test_helpers.mjs";

export async function verifyPathAndBatch(page, command, scratch) {
  const run = async (...args) => {
    const job = await command(page, ...args);
    assert.equal(job.status, "committed", JSON.stringify(job.error));
    return job.result;
  };
  await importDesign(page, "path.v", `module top(input a,output y,z);
    mid left(.a(a),.y(y)); mid right(.a(a),.y(z)); endmodule
    module mid(input a,output y); BUF foo(.A(a),.Y(y)); endmodule`);
  await page.locator("#statusBar").filter({ hasText:"Loaded path.v" }).waitFor();
  await run("path","add","start","top/a");
  await page.evaluate(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(data, ...args) {
      if (data.request?.query?.kind !== "resolve") return send.call(this, data, ...args);
      Worker.prototype.postMessage = send;
      window.releaseEndpoint = () => send.call(this, data, ...args);
    };
  });
  const pending = command(page, "path", "add", "end", "top/y");
  await page.waitForFunction(() => !!window.releaseEndpoint);
  await page.locator('#pathPanel [data-path-action="clear"]').click();
  await page.evaluate(() => window.releaseEndpoint());
  const retired = await pending;
  assert.equal(retired.status, "cancelled");
  assert.equal(retired.error.code, "CANCELLED");
  const empty = await run("path","draft");
  assert.deepEqual([empty.starts, empty.ends], [[], []]);
  assert.match(await page.locator("#pathDraft").innerText(), /Starts \(0\)[\s\S]*Ends \(0\)/);

  const first = await run("path","apply","--from","top/a","--to","top/y","--through","top/right/foo/A","--cross-hierarchy");
  assert.equal(first.status, "no-path");
  const draft = await run("path","draft");
  assert.equal(draft.rootModuleName, "top");
  assert.equal(draft.scope, "cross-hierarchy");
  assert.equal(draft.through.length, 1);
  assert.deepEqual(first.through, draft.through);
  assert.equal((await run("path","apply")).status, "no-path");
  const reset = await run("path","apply","--cross-hierarchy");
  assert.equal(reset.status, "complete");
  assert.deepEqual(reset.discardedConstraints.through, draft.through);
  assert.deepEqual(reset.through, []);
  assert.match(reset.notice, /through-points/);
  await run("path", "clear");

  const paths = Array.from({length:512}, (_, i) => ({ id:"via-" + i, label:"Critical path", starts:["top/a"],
    ends:[i ? "top/z" : "top/y"], slack:-30 }));
  await page.locator("#timingInput").setInputFiles({ name:"paths.json", mimeType:"application/json",
    buffer: Buffer.from(JSON.stringify({module:"top", unit:"ps", paths})) });
  const list = page.locator("#pathTimingPaths");
  await list.locator("summary").click();
  assert.equal(await list.locator(".path-row").count(), paths.length);
  for (const [i, path] of paths.slice(0, 2).entries()) {
    const row = list.locator(".path-row").nth(i);
    const label = await row.locator("button").getAttribute("aria-label");
    for (const field of [path.id, path.ends[0], "-30 ps"]) {
      assert.ok(label.includes(field));
      assert.ok((await row.textContent()).includes(field));
    }
  }
  await page.locator("#pathFind").fill("a");
  const start = page.locator('#pathCandidates [data-path-action="starts"]').first();
  await start.waitFor();
  await list.evaluate(host => {
    window.insertedPaths = 0;
    new MutationObserver(records => {
      for (const change of records) for (const node of change.addedNodes) {
        window.insertedPaths += node.matches?.(".path-row") ? 1 : node.querySelectorAll?.(".path-row").length || 0;
      }
    }).observe(host, { childList:true, subtree:true });
  });
  await start.click();
  await page.locator("#pathDraft").filter({ hasText:"Starts (1)" }).waitFor();
  await run("path","draft");
  assert.equal(await page.evaluate(() => window.insertedPaths), 0);
  assert.equal(await list.locator("details[open]").count(), 1);
  for (const [i, path] of paths.slice(0, 2).entries()) {
    await list.locator(".path-row").nth(i).locator("button").click();
    const report = page.locator("#pathReportDialog");
    await report.waitFor();
    await report.locator('[data-path-action="close-report"]').click();
    const actual = await run("path", "draft");
    assert.equal(actual.ends.length, 1);
    assert.equal(actual.rootModuleName, "top");
    assert.ok((await page.locator("#pathDraft").innerText()).includes(path.ends[0]));
  }
  assert.equal(await page.evaluate(() => window.insertedPaths), 0);

  const files = [];
  for (let i = 0; i < 10; i++) {
    const file = join(scratch, "prefix" + i + ".v");
    await writeFile(file, `module prefix${i}(input a,output y); BUF b(.A(a),.Y(y)); endmodule`);
    files.push(file);
  }
  await page.evaluate(() => {
    window.sentSources = [];
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(data, ...args) {
      const request = data.request;
      if (request?.kind === "verilog") window.sentSources.push(request.sources.length);
      return send.call(this, data, ...args);
    };
  });
  const receipt = await run("files","import", ...files);
  assert.equal(receipt.files.filter(file => file.status === "committed").length, files.length);
  assert.deepEqual(await page.evaluate(() => window.sentSources), files.map(() => 1));
  await list.waitFor({state:"hidden"});
  console.log("Old endpoint cancelled, ordered conditions preserved, STA reinsertions 0/512, remote Verilog transfers 10/10.");
}
