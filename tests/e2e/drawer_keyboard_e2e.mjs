import assert from "node:assert/strict";
import { readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

async function keyboard({ page }) {
  const button = id => page.locator("#" + id);
  const focused = async selector => assert.equal(await page.evaluate(css => document.activeElement?.matches(css), selector), true, selector);
  const press = key => page.keyboard.press(key);
  const activate = async (id, key) => {
    await button(id).focus();
    await press(key);
  };
  const escapeTo = async id => {
    await press("Escape");
    await focused("#" + id);
    assert.equal(await button(id).getAttribute("aria-expanded"), "false");
  };
  await activate("showPathButton", "Enter");
  await focused("#pathFind");
  await press("Escape");
  await focused("#showPathButton");
  assert.equal(await button("navigatorPanel").isVisible(), false);
  await activate("toggleNavigatorButton", "Enter");
  await focused("#pathTab");
  await press("Home");
  await focused("#hierarchyTab");
  await press("ArrowRight");
  await focused("#designTab");
  await escapeTo("toggleNavigatorButton");
  await press("Space");
  await focused("#designTab");
  await press("Shift+Tab");
  await focused('[data-close-panel="navigator"]');
  await press("Shift+Tab");
  assert.ok(await page.evaluate(() => !document.activeElement.closest("#navigatorPanel")), "Tab should leave the drawer");
  await escapeTo("toggleNavigatorButton");

  await button("toggleNavigatorButton").click();
  await focused("#toggleNavigatorButton");
  await button("toggleNavigatorButton").click();
  await activate("toggleInspectorButton", "Space");
  await focused('#inspectorPanel [aria-selected="true"], [data-close-panel="inspector"]');
  await escapeTo("toggleInspectorButton");
  await activate("selectionSummaryButton", "Enter");
  await focused('#inspectorPanel [aria-selected="true"], [data-close-panel="inspector"]');
  await escapeTo("selectionSummaryButton");

  await activate("toggleDiagnosticsButton", "Space");
  await focused("#closeDiagnosticsButton");
  await escapeTo("toggleDiagnosticsButton");
  await press("Enter");
  await press("Space");
  await focused("#toggleDiagnosticsButton");
  await activate("toggleNavigatorButton", "Enter");
  await activate("toggleProcessLogButton", "Space");
  await focused("#processLogLevelFilter");
  await press("Tab");
  await focused("#processLogPhaseFilter");
  await escapeTo("toggleProcessLogButton");
  await escapeTo("toggleNavigatorButton");

  await button("searchInput").focus();
  await button("toggleProcessLogButton").evaluate(toggle => toggle.click());
  await focused("#searchInput");
  await button("closeProcessLogButton").evaluate(close => close.click());
  await focused("#searchInput");
  await page.evaluate(() => window.dispatchEvent(new ErrorEvent("error", { error: new Error("Background failure") })));
  assert.ok(await button("processLogLevelFilter").isVisible());
  await focused("#searchInput");
  await button("closeProcessLogButton").evaluate(close => close.click());
  await button("processLogLevelFilter").evaluate(filter => {
    filter.focus = () => { throw new Error("Injected focus error", { cause: new Error("Missing entry") }); };
  });
  await activate("toggleProcessLogButton", "Enter");
  await focused("#toggleProcessLogButton");
  const { visible: [record], entries } = await readFailureLog(page, "warning", "Could not focus drawer control", 1);
  assert.equal(record.code, "workbench.drawer-focus-failed");
  assert.equal(record.controlId, "processLogLevelFilter");
  assert.equal(record.error.cause.message, "Missing entry");
  assert.match(record.error.stack, /workbench_shell_controller/);
  assert.deepEqual(entries.filter(entry => entry.details?.code === record.code).map(entry => entry.details), [record]);
}

await runInspectorCases({ run: keyboard, viewport: { width: 1024, height: 640 } });
console.log("Keyboard drawer focus, Escape, Tab, pointer, programmatic opens and JSONL passed");
