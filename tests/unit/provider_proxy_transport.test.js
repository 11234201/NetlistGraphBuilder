import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const python = process.env.NGB_PYTHON || (process.platform === "win32" ? "python" : "python3");
test("Python Provider transport handles Windows-style closed sockets without weakening timeout, cancellation or byte budgets", t => {
  const result = spawnSync(python, ["-B", fileURLToPath(new URL("../e2e/provider_proxy_transport_test.py", import.meta.url))],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  if (result.error?.code === "ENOENT") { t.skip("Optional Python host is unavailable"); return; }
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /Ran 7 tests/);
});
