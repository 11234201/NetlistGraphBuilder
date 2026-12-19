import assert from "node:assert/strict";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

async function pick({ page, mount }) {
  await importDesign(page, "endpoints.v", `
    module top(input [0:3] a, output y); leaf u1(.a(a), .z(y)); endmodule
    module leaf(input [0:3] a, output z); BUF_X1 gate0(.A(a[2]),.Z(z)); endmodule`);
  await mount.locator('[data-node-id="cell:u1"]').waitFor();
  await page.locator("#showPathButton").click();
  await page.locator("#pathAcrossHierarchy").check();
  const input = page.locator("#pathFind"), candidates = page.locator("#pathCandidates");
  const draft = page.locator("#pathDraft .path-row");
  await input.fill("top/u1/a");
  await candidates.locator(".query-progress").filter({ hasText: "3 results" }).waitFor();
  const roles = ["pin", "port", "net"];
  for (const [i, role] of roles.entries()) {
    const row = candidates.locator(".path-row").filter({ hasText: "· " + role + " · input" });
    assert.equal(await row.count(), 1);
    assert.ok((await row.innerText()).includes(role === "pin" ? "in top" : "in top/u1"));
    await row.locator('[data-path-action="starts"]').click();
    assert.equal(await draft.count(), i + 1);
  }
  await page.locator("#toggleNavigatorButton").click();
  await page.locator("#toggleNavigatorButton").click();
  await candidates.locator(".query-progress").filter({ hasText: "3 results" }).waitFor();
  for (const role of roles) assert.equal(await draft.filter({ hasText: "· " + role + " " }).count(), 1);
  await draft.filter({ hasText: "· port " }).locator("button").click();
  assert.equal(await draft.count(), 2);
  await candidates.locator(".path-row").filter({ hasText: "· port " }).locator('[data-path-action="ends"]').click();
  assert.equal(await page.locator("#pathDraft section").filter({ hasText: "Ends (1)" }).getByText(/· port /).count(), 1);
  await input.fill("top/u1/a[1:3]");
  await candidates.locator(".query-progress").filter({ hasText: "1 result" }).waitFor();
  assert.equal(await candidates.locator("[data-query-resume]").count(), 0);
  assert.equal(await page.locator("#processLogList .level-error").count(), 0);
}

async function coverage({ page, mount }) {
  await importDesign(page, "many.v", "module top();\n" +
    Array.from({ length: 2000 }, (_, i) => `leaf u${i}();`).join("\n") +
    "\nendmodule\nmodule leaf(input a, output y); BUF_X1 gate(.A(a),.Z(y)); endmodule");
  await mount.locator(".search-first-empty").waitFor();
  await page.locator("#showPathButton").click();
  await page.locator("#pathAcrossHierarchy").check();
  const input = page.locator("#pathFind"), candidates = page.locator("#pathCandidates");
  await input.fill("no_such_gate");
  await candidates.getByText(/Partial.*instance limit.*full path/i).waitFor();
  assert.equal(await candidates.locator("[data-query-resume]").count(), 0);
  await input.fill("top/u1999/gate/Z");
  await candidates.getByText("top/u1999/gate/Z", { exact: false }).first().waitFor();
  await input.fill("top/u2000/gate/Z");
  await candidates.getByText("No matching endpoints").waitFor();
  const { visible: [details], entries } = await readFailureLog(page, "warning", "show-path.find.partial", 1);
  assert.equal(details.operation, "show-path.find");
  assert.ok(details.documentId && details.requestId && details.sessionId);
  assert.equal(details.occurrences, 2000);
  assert.equal(details.reason, "instances");
  assert.deepEqual(entries.filter(row => row.details?.code === "show-path.find.partial").map(row => row.details), [details]);
  assert.equal(entries.some(row => row.level === "error" && row.details?.operation === "show-path.find"), false);
}

const viewport = { width: 1600, height: 900 };
await runInspectorCases({ run: coverage, viewport }, { run: pick, viewport });
console.log("Hierarchy endpoint coverage, Process Log and JSONL, ambiguous choices and draft identities passed");
