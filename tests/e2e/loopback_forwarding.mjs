import assert from "node:assert/strict";
import { request } from "node:http";
import { json } from "node:stream/consumers";

const browser = "/__ngb/workbench";
const shell = "/api/workbench/command";
const provider = "/api/provider/config";
const events = "/api/workbench/events";

export async function verifyLoopbackForwarding({ port, pairUrl }) {
  const token = new URLSearchParams(new URL(pairUrl).hash.slice(1)).get("ngb");
  assert.ok(token, "Expected a browser pairing token");
  const join = { version: 1, op: "join", token };
  const command = { version: 1, op: "command", argv: ["design", "info", "--async"] };

  async function call(hostname, host, path, body, expected = 200, origin = `http://${host}`) {
    const headers = { host };
    if (path !== shell) headers.origin = origin;
    if (path !== browser) headers.authorization = "Bearer " + token;
    if (body) headers["content-type"] = "application/json";
    const response = await new Promise((resolve, reject) => {
      request({ hostname, port, path, headers, method: body ? "POST" : "GET",
        agent: false, signal: AbortSignal.timeout(5000) }, resolve)
        .on("error", reject).end(JSON.stringify(body));
    });
    try {
      assert.equal(response.statusCode, expected, `${path} via ${hostname} with Host ${host}`);
      if (path === events && expected === 200) {
        assert.match(response.headers["content-type"], /^text\/event-stream/);
        return;
      }
      return await json(response);
    } finally {
      response.destroy();
    }
  }

  // A TCP tunnel may connect to ::1 while preserving the browser's local address and port.
  const forwarded = "127.0.0.1:4173";
  for (const [hostname, host] of [["::1", forwarded], ["::1", `[::1]:${port}`], ["127.0.0.1", `127.0.0.1:${port}`]]) {
    const page = await call(hostname, host, browser, join);
    assert.ok(page.connection);
    const receipt = await call(hostname, host, shell, command);
    assert.equal(receipt.status, "queued");
    assert.equal(receipt.page, page.page);
    assert.equal((await call(hostname, host, provider)).protocol, "ngb-provider/1.0");
    await call(hostname, host, events);
    await call(hostname, host, browser, { version: 1, op: "leave", page: page.page, connection: page.connection });
  }

  for (const path of [provider, events, browser]) {
    const denial = await call("::1", forwarded, path, path === browser ? join : undefined, 403, "http://localhost:4173");
    assert.equal(denial.error.code, path === provider ? "provider.forbidden" : "ACCESS_DENIED");
  }
  for (const path of [provider, events, shell]) {
    const denial = await call("::1", "localhost:4173", path, path === shell ? command : undefined, 403);
    assert.equal(denial.error.code, path === provider ? "provider.forbidden" : "ACCESS_DENIED");
  }
}
