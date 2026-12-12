import { createInterface } from "node:readline";

function failure(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code, operation: "yosys.online.tcl" });
}

function decode(hex) {
  if (hex.length % 2 || /[^0-9a-f]/i.test(hex)) throw failure("qa.invalid-reply", "Invalid Tcl hex field");
  return Buffer.from(hex, "hex").toString("utf8");
}

// Keep the first transport or protocol error, even if it arrives between
// commands. A late reply cannot repair a closed channel or replace evidence.
export function drive(shell, samples, signal) {
  const events = [], owners = new Map(), pending = new Map();
  const lines = createInterface({ input: shell.stdout, crlfDelay: Infinity });
  let serial = 0, fault, stopped = false;
  function fail(error) {
    if (fault) return;
    fault = error;
    for (const finish of pending.values()) finish(error);
    pending.clear();
  }
  function assertHealthy() {
    if (fault) throw fault;
  }
  function transportError(error) {
    fail(failure("qa.tcl-transport", "Tcl transport failed", error));
  }
  function abort() {
    fail(failure("qa.tcl-aborted", "Tcl session aborted", signal.reason));
  }
  function disconnected() {
    stopped = true;
    if (pending.size || !shell.stdin.writableEnded) fail(failure("qa.tcl-closed", "Tcl disconnected before shutdown"));
  }
  function exited(code, reason) {
    if (code !== 0) fail(failure("qa.tcl-exit", "Tcl exited with " + (reason || code)));
    disconnected();
  }
  function receive(line) {
    if (fault) return;
    const [type, ...fields] = line.split(" ");
    const [id, status, hex] = fields;
    try {
      if (type === "QA_CLEAR") events.push({ cleared: true });
      if (type === "QA_EVENT") {
        if (fields.length !== 10) throw failure("qa.invalid-reply", "Incomplete Tcl selection event");
        const [requestId, pageId, side, rev, root, path, moduleName, kind, gate, localId] = fields.map(decode);
        events.push({ requestId, pageId, side: side || "single", revision: Number(rev), root, path, moduleName,
          kind, gate, localId, at: performance.now() });
      }
      if (type === "QA_OWNER") {
        if (!id || !/^\d+$/.test(status) || fields.length > 3) throw failure("qa.invalid-reply", "Invalid Yosys selection receipt");
        if (owners.has(id)) throw failure("qa.duplicate-owner", "Duplicate Yosys selection receipt");
        owners.set(id, { receiptId: id, cells: Number(status), at: performance.now(),
          ...(hex !== undefined && { selected: decode(hex) }) });
      }
      if (type === "QA_REPLY") {
        const finish = pending.get(id);
        if (!finish) throw failure("qa.unexpected-reply", "Duplicate or unknown Tcl reply");
        if (!/^\d+$/.test(status) || fields.length > 3) throw failure("qa.invalid-reply", "Invalid Tcl reply");
        const value = decode(hex ?? "");
        pending.delete(id);
        finish(null, status, value);
      }
    } catch (error) { fail(error); }
  }
  lines.on("line", receive);
  lines.on("error", transportError);
  lines.once("close", disconnected);
  shell.on("error", transportError);
  shell.stdin.on("error", transportError);
  shell.stdin.once("close", disconnected);
  shell.stdout.once("close", disconnected);
  shell.once("exit", exited);
  shell.once("close", (code, reason) => {
    exited(code, reason);
    signal?.removeEventListener("abort", abort);
    lines.close();
    lines.off("line", receive);
    lines.off("error", transportError);
    shell.off("exit", exited);
    shell.off("error", transportError);
    shell.stdin.off("close", disconnected);
    shell.stdin.off("error", transportError);
    shell.stdout.off("close", disconnected);
  });
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });

  function evaluate(script, label = "query") {
    return new Promise((resolve, reject) => {
      assertHealthy();
      if (stopped || !shell.stdin.writable) throw failure("qa.tcl-closed", "Tcl is no longer writable");
      const id = String(++serial), start = performance.now();
      pending.set(id, (error, status, value) => {
        samples.push({ id, label, start, ms: performance.now() - start });
        if (error) reject(error);
        else if (status === "0") resolve(value);
        else reject(failure("qa.tcl-command", "Tcl command " + id + " (" + label + "): " + value));
      });
      try {
        shell.stdin.write(id + " " + Buffer.from(script).toString("hex") + "\n", error => {
          if (error) transportError(error);
        });
      } catch (error) { transportError(error); }
    });
  }
  return { evaluate, events, owners, assertHealthy };
}
