import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { drive } from "../e2e/yosys_online_driver.mjs";

const hex = text => Buffer.from(text).toString("hex");

function harness(t, controller = new AbortController()) {
  const shell = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const samples = [], driver = drive(shell, samples, controller.signal);
  const send = line => shell.stdout.write(line + "\n");
  function close() {
    shell.stdin.end();
    shell.stdout.end();
    shell.emit("close", 0);
  }
  t.after(() => { if (!shell.stdin.writableEnded) close(); });
  return { ...driver, shell, samples, controller, send, close };
}

test("online Tcl driver correlates replies and preserves exact owner identities through clean exit", async t => {
  const h = harness(t);
  const first = h.evaluate("clock milliseconds", "clock"), second = h.evaluate("checkCore 6");
  assert.equal(h.shell.stdin.read().toString(), "1 " + hex("clock milliseconds") + "\n2 " + hex("checkCore 6") + "\n");
  const moduleName = "$paramod\\core_pipe_large", gate = "$abc$门[0]", selected = moduleName + "/" + gate;
  h.send("QA_REPLY 2 0 " + hex(moduleName));
  h.send("QA_CLEAR");
  h.send("QA_EVENT " + ["s1", "p1", "", "6", "soc_opt_demo", "u_core", moduleName, "cell", gate, gate].map(hex).join(" "));
  h.send("QA_OWNER s1 1 " + hex(selected));
  h.send("QA_OWNER s2 0");
  h.send("QA_REPLY 1 0 " + hex("123"));
  assert.deepEqual(await Promise.all([first, second]), ["123", moduleName]);
  assert.deepEqual(h.samples.map(({ id, label }) => [id, label]), [["2", "query"], ["1", "clock"]]);
  const [, event] = h.events;
  assert.deepEqual(h.events, [{ cleared: true }, { requestId: "s1", pageId: "p1", side: "single", revision: 6,
    root: "soc_opt_demo", path: "u_core", moduleName, kind: "cell", gate, localId: gate, at: event.at }]);
  const receipt = h.owners.get("s1");
  assert.deepEqual(receipt, { receiptId: event.requestId, cells: 1, selected, at: receipt.at });
  assert.ok(receipt.at >= event.at);
  assert.equal(h.owners.get("s2").selected, undefined);
  h.close();
  assert.equal(getEventListeners(h.controller.signal, "abort").length, 0);
  assert.equal(h.shell.stdin.listenerCount("error"), 0);
  h.controller.abort();
  h.assertHealthy();
  await assert.rejects(h.evaluate("late"), { code: "qa.tcl-closed" });
});

test("online Tcl driver isolates command failures and rejects duplicate or malformed receipts", async t => {
  const h = harness(t);
  const failed = h.evaluate("bad", "failed"), ok = h.evaluate("good");
  h.send("QA_REPLY 1 1 " + hex("Tcl failure"));
  h.send("QA_REPLY 2 0 ");
  await assert.rejects(failed, { code: "qa.tcl-command", message: /failed.*Tcl failure/ });
  assert.equal(await ok, "");
  h.assertHealthy();
  h.send("QA_REPLY 2 0 ");
  assert.throws(h.assertHealthy, { code: "qa.unexpected-reply" });

  const owner = harness(t);
  owner.send("QA_OWNER keep 0 " + hex("first"));
  owner.send("QA_OWNER keep 1 " + hex("replacement"));
  assert.throws(owner.assertHealthy, { code: "qa.duplicate-owner" });
  assert.equal(owner.owners.get("keep").selected, "first");
  const broken = harness(t), pending = broken.evaluate("probe");
  broken.send("QA_REPLY 1 0 0x");
  await assert.rejects(pending, { code: "qa.invalid-reply" });
});

test("online Tcl driver settles pending and future commands after exit, transport failure or cancellation", async t => {
  const cause = new Error("transport stopped");
  for (const [stop, code] of [
    [h => h.shell.emit("exit", 1), "qa.tcl-exit"],
    [h => h.shell.emit("close", 0), "qa.tcl-closed"],
    [h => h.shell.emit("error", cause), "qa.tcl-transport"],
    [h => h.shell.stdin.emit("error", cause), "qa.tcl-transport"],
    [h => h.shell.stdout.emit("error", cause), "qa.tcl-transport"],
    [h => h.shell.stdin.emit("close"), "qa.tcl-closed"],
    [h => h.shell.stdout.emit("close"), "qa.tcl-closed"],
    [h => h.controller.abort(cause), "qa.tcl-aborted"]
  ]) {
    const h = harness(t), first = h.evaluate("one"), second = h.evaluate("two");
    stop(h);
    const check = { code, operation: "yosys.online.tcl" };
    if (code === "qa.tcl-transport" || code === "qa.tcl-aborted") check.cause = cause;
    await assert.rejects(first, check);
    await assert.rejects(second, check);
    await assert.rejects(h.evaluate("late"), check);
    assert.throws(h.assertHealthy, check);
    assert.equal(h.samples.length, 2);
  }
});

test("online Tcl driver rejects pre-aborted, idle-exit and failed-write commands without waiting for close", async t => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(harness(t, controller).evaluate("never"), { code: "qa.tcl-aborted" });
  const idle = harness(t);
  idle.shell.emit("exit", 0);
  await assert.rejects(idle.evaluate("late"), { code: "qa.tcl-closed" });
  const cause = new Error("broken pipe");
  for (const write of [() => { throw cause; }, (_, callback) => callback(cause)]) {
    const h = harness(t);
    h.shell.stdin.write = write;
    await assert.rejects(h.evaluate("send"), { code: "qa.tcl-transport", cause });
  }
});
