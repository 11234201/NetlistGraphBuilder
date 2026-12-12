import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { displayed, verifyDiagnostics } from "../e2e/large_shell_probe.mjs";
import { assertLazy } from "../e2e/large_shell_navigation.mjs";

test("large-shell fails on unclassified, unexpected and repeated errors", () => {
  const missing = { level: "error", code: "OBJECT_NOT_FOUND" };
  verifyDiagnostics([{ level: "warning", code: "timing.partial-match" }]);
  verifyDiagnostics([missing], missing.code);
  verifyDiagnostics([{ ...missing, level: "warning" }], missing.code);
  assert.throws(() => verifyDiagnostics([{ level: "error" }]));
  assert.throws(() => verifyDiagnostics([], missing.code));
  assert.throws(() => verifyDiagnostics([missing, missing], missing.code));
  assert.throws(() => verifyDiagnostics([missing, { level: "error", code: "STALE_DOCUMENT" }], missing.code));
});

test("large-shell distinguishes an available revision from the displayed one", async () => {
  let busy = false, delivered;
  const bar = {
    getAttribute: () => String(busy),
    querySelector: () => ({ textContent: "Live soc · displayed rev 10 · revision 11 available" })
  };
  const page = { waitForFunction(fn, rev) {
    delivered = runInNewContext("(" + fn + ")(rev)", { rev, document: { querySelector: () => bar } });
  } };
  for (const rev of [1, 10, 11]) {
    await displayed(page, rev);
    assert.equal(delivered, rev === 10);
  }
  busy = true;
  await displayed(page, 10);
  assert.equal(delivered, false);
});

test("large-shell rejects recursive hierarchy and implicit full module reads", () => {
  const root = { method: "design.getHierarchy", depth: 1, parentOccurrencePath: [] };
  const graph = { method: "design.getModuleGraph", moduleName: "top" };
  const fixture = (...requests) => ({ requests: () => requests });
  assertLazy(fixture(root, { ...graph, includeLeafCells: false }));
  assert.throws(() => assertLazy(fixture(root, graph)));
  assert.throws(() => assertLazy(fixture(root, { ...graph, includeLeafCells: true })));
  assert.throws(() => assertLazy(fixture(root, { ...root, depth: 64 })));
  assert.throws(() => assertLazy(fixture({ ...root, parentOccurrencePath: ["u0"] })));
});
