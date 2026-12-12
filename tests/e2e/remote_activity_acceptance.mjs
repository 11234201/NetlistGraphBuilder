import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyRemoteActivity({ ok, run, page, dir, target }) {
  const source = ["first", "second"].map(name =>
    `module ${name}(input a,output y); BUF ${name}_buf(.A(a),.Y(y)); endmodule`).join("\n");
  await ok("design", "open", "--text", source, "--name", "activity.v");
  await ok("log", "filter", "--level", "all", "--phase", "all");
  const modules = (await ok("module", "list")).result;
  const initial = modules.find(row => row.active).name;
  const next = modules.find(row => !row.active).name;
  const pill = page.locator("#workspaceActivities .workspace-activity-pill:visible");
  const cancelled = new Map();
  await page.evaluate(() => {
    const send = Worker.prototype.postMessage, stop = Worker.prototype.terminate;
    const state = window.remoteActivityTest = {
      old: document.getElementById("schematicMount").firstElementChild, held: new Set(),
      restore() { Worker.prototype.postMessage = send; Worker.prototype.terminate = stop; }
    };
    Worker.prototype.postMessage = function(message, ...rest) {
      if (message?.request?.kind === "workspace") { state.held.add(this); return; }
      return send.call(this, message, ...rest);
    };
    Worker.prototype.terminate = function() { state.held.delete(this); return stop.call(this); };
  });
  try {
    for (const fromCli of [true, false]) {
      const { requestId } = await ok("--async", "module", "open", next);
      await page.waitForFunction(() => window.remoteActivityTest.held.size, undefined, {timeout: 10000});
      await pill.waitFor({ timeout: 5000 });
      assert.match(await pill.locator(".activity-caption").textContent(), /^Remote: /);
      assert.equal((await ok("activity", "cancel", "unrelated-id")).result.cancelled, false);
      assert.equal(await pill.count(), 1);
      if (fromCli) assert.equal((await ok("activity", "cancel", requestId)).result.cancelled, true);
      else await pill.locator("button").click();
      const receipt = await run("job", "wait", requestId);
      assert.equal(receipt.status, "cancelled", JSON.stringify(receipt));
      assert.equal(receipt.error?.code, "CANCELLED");
      const details = receipt.error.details;
      assert.equal(details.requestId, requestId);
      assert.equal(details.page, target);
      assert.ok(details.activityId && details.phase);
      cancelled.set(requestId, details);
      await pill.waitFor({state: "hidden"});
      assert.ok(await page.evaluate(() => !window.remoteActivityTest.held.size &&
        window.remoteActivityTest.old === document.getElementById("schematicMount").firstElementChild));
      assert.equal((await ok("module", "list")).result.find(row => row.active).name, initial);
      assert.equal((await ok("activity", "cancel", requestId)).result.cancelled, false);
    }
  } finally {
    await page.evaluate(() => { window.remoteActivityTest.restore(); delete window.remoteActivityTest; });
  }
  assert.equal((await ok("module", "open", next)).result.name, next);
  const path = join(dir, "remote-activity.jsonl");
  await ok("log", "export", "--out", path);
  const records = (await readFile(path, "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line));
  for (const [requestId, receipt] of cancelled) {
    const owned = records.filter(row => row.details?.requestId === requestId);
    assert.ok(!owned.some(row => row.level === "error"));
    const events = owned.filter(row => row.level === "debug" && row.details.activityId === receipt.activityId);
    assert.equal(events.length, 1, JSON.stringify(owned));
    const [{ details, sequence }] = events;
    assert.equal(details.page, target);
    assert.equal(details.command, "module open");
    assert.equal(details.phase, receipt.phase);
    await ok("log", "detail", String(sequence));
    await page.locator(`[data-log-sequence="${sequence}"] details[open]`).waitFor();
  }
  await ok("ui", "panel", "log", "close");
  return { cancelled: cancelled.size, queueResumed: true, logDetails: true };
}
