import assert from "node:assert/strict";
import { checkConnectionModes, importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const busDesign = `
module top(input [3:0] a, output [3:0] b);
  child c(.q({a[3:2],a[1:0]}), .y(b));
endmodule
module child(input [3:0] q, output [3:0] y);
  BUF u(.A(q), .Y(y));
endmodule`;

const compareDesign = `
module top(input a,b, output y);
  child inst(.a(b), .b(a), .y(y));
endmodule
module child(input a,b, output y);
  AND2_X1 g(.A1(a), .A2(b), .ZN(y));
endmodule
module reference(input a, output y);
  BUF dummy(.A(a), .Y(y));
endmodule`;

function parentNet(page, boundary) {
  return page.locator("#selectionDetails .hierarchy-connection-section tbody tr")
    .filter({ has: page.getByText(boundary, { exact: true }) })
    .locator('[data-selection-target-kind="net"][data-selection-target-module="top"]');
}

async function checkBusBindings({ page, mount: single }) {
  await importDesign(page, "parent_connections.v", busDesign);
  const cell = single.locator('[data-node-id="cell:u"] .node-shape');
  await single.locator('[data-node-id="cell:c"] .node-shape').dblclick();
  await cell.waitFor();
  await page.locator("#fitButton").click();
  await cell.click();
  await page.locator('[data-inspector-tab="connections"]').click();

  await checkConnectionModes(page, "q[0]", async value => {
    if (value === "bits") {
      await page.locator("#fitButton").click();
      await cell.click();
    }
    await page.locator("#selectionDetails [data-selection-label]").filter({ hasText: /^u$/ }).waitFor();
    for (let bit = 0; bit < 4; bit++) {
      const link = parentNet(page, `child.q[${bit}]`);
      assert.equal(await link.count(), 1, `${value} must expose one parent for q[${bit}]`);
      assert.equal(await link.getAttribute("data-selection-target-name"), `a[${bit}]`);
      assert.equal(await link.getAttribute("data-selection-target-occurrence"), "[]");
    }
  });
  await parentNet(page, "child.q[0]").click();
  await single.locator('.edge.is-selected[data-net="a[0]"]').first().waitFor();
  assert.equal(await page.locator("#moduleHierarchyCurrent").textContent(), "top");
  assert.equal(await single.locator('.edge.is-selected[data-net="a[3]"]').count(), 0);
}

async function injectParentFailure(page) {
  await page.route("**/src/app/pin_hierarchy_workspace.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("export function confirmPinHierarchyWorkspace(", "function confirmWorkspace(");
    await route.fulfill({ response, body: body + `
      export function confirmPinHierarchyWorkspace(workspace, target) {
        if (target.kind === "net" && globalThis.failParentOnce) {
          globalThis.failParentOnce = false;
          throw Object.assign(new Error("Injected parent validation failure", {
            cause: new Error("Missing parent endpoint")
          }), { code: "TEST_PARENT_VALIDATION" });
        }
        return confirmWorkspace(workspace, target);
      }
    ` });
  });
}

async function checkFailedNavigation(page, link) {
  const childSvg = await page.locator("#rightSchematicMount svg").elementHandle();
  await page.evaluate(() => { globalThis.failParentOnce = true; });
  await link.click();
  await page.locator("#statusBar").filter({ hasText: "Could not open the selected connection" }).waitFor();
  assert.ok(await childSvg.evaluate(svg => svg.isConnected), "A failed candidate must keep the original drawing");
  assert.equal(await page.locator("#rightModuleSelect").inputValue(), "child");
  await page.locator('#rightSchematicMount [data-node-id="cell:g"].is-selected').waitFor();
  await link.waitFor();
  const { visible: [details], entries } = await readFailureLog(page, "error", "TEST_PARENT_VALIDATION", 1);
  assert.equal(details.operation, "navigation.hierarchy.connection");
  assert.equal(details.side, "right");
  assert.equal(details.sessionId, "compare:right");
  assert.equal(details.moduleName, "child");
  assert.deepEqual(details.occurrencePath, ["inst"]);
  assert.equal(details.targetModuleName, "top");
  assert.equal(details.netName, "b");
  assert.equal(details.outcome, "previous-workspace-retained");
  assert.ok(details.requestId && details.jobId && details.provider && details.documentId && details.documentRevision != null);
  assert.equal(details.error.code, "TEST_PARENT_VALIDATION");
  assert.equal(details.error.cause.message, "Missing parent endpoint");
  assert.match(details.error.stack, /confirmPinHierarchyWorkspace/);
  const failures = entries.filter(entry => entry.details?.operation === details.operation && entry.level === "error");
  assert.deepEqual(failures.map(entry => entry.details), [details]);
  assert.equal(failures[0].phase, "navigation");
}

async function checkCompareParent({ page }) {
  await importDesign(page, "parent_connections.v", compareDesign);
  const left = page.locator("#leftSchematicMount"), right = page.locator("#rightSchematicMount");
  const moduleA = page.locator("#leftModuleSelect"), moduleB = page.locator("#rightModuleSelect");
  await page.locator('#schematicMount [data-node-id="cell:inst"]').waitFor();
  await page.locator("#compareButton").click();
  await moduleA.selectOption("reference");
  await moduleB.selectOption("top");
  await page.locator("#applyCompareButton").click();
  const dummy = left.locator('[data-node-id="cell:dummy"]');
  await dummy.locator(".node-shape").click();
  const selectedA = left.locator('[data-node-id="cell:dummy"].is-selected');
  await selectedA.waitFor();
  const oppositeSvg = await left.locator("svg").elementHandle();

  await right.locator('[data-node-id="cell:inst"] circle[data-pin-name="a"]').first().dblclick();
  await right.locator('[data-port-name="a"].is-selected').waitFor();
  await page.locator("#fitButton").click();
  await right.locator('[data-node-id="cell:g"] .node-shape').click({ position: { x: 10, y: 15 } });
  await page.locator('[data-inspector-tab="connections"]').click();
  const parent = parentNet(page, "child.a");
  assert.equal(await parent.getAttribute("data-selection-target-name"), "b");
  assert.equal(await moduleB.inputValue(), "child");
  await checkFailedNavigation(page, parent);
  assert.equal(await selectedA.count(), 1);
  await parent.click();
  // Both modules contain b. Only top.b drives inst.a, while child.b drives g.A2.
  await right.locator('.edge.is-selected[data-net="b"]').first().waitFor();
  assert.equal(await moduleB.inputValue(), "top");
  await page.locator('#selectionDetails [data-object-connections] [data-selection-target-id="cell:inst"]')
    .filter({ hasText: "inst.a" }).waitFor();
  assert.equal(await moduleA.inputValue(), "reference");
  assert.ok(await oppositeSvg.evaluate(svg => svg.isConnected), "Parent navigation must keep side A mounted");
  assert.equal(await selectedA.count(), 1);
  await page.keyboard.press("Alt+ArrowLeft");
  await right.locator('[data-node-id="cell:g"].is-selected').waitFor();
  assert.equal(await moduleB.inputValue(), "child");
  await parent.waitFor();
  assert.equal(await parent.getAttribute("data-selection-target-name"), "b");
  assert.equal(await moduleA.inputValue(), "reference");
  assert.equal(await selectedA.count(), 1);
}

await runInspectorCases(
  { run: checkBusBindings },
  { run: checkCompareParent, setup: injectParentFailure }
);

console.log(JSON.stringify({ single: ["bus", "bits"], compare: "child.a → top.b", undo: true, failureLog: true }));
