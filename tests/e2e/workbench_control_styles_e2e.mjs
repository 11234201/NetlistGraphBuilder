import assert from "node:assert/strict";
import { importDesign, runInspectorCases } from "./inspector_test_helpers.mjs";

// Exercise the loaded stylesheets, including controls that are built after import.
async function control(locator) {
  await locator.waitFor();
  const style = await locator.evaluate(element => {
    const { borderTopStyle, backgroundColor, cursor } = getComputedStyle(element);
    const { width, height } = element.getBoundingClientRect();
    return { borderTopStyle, backgroundColor, cursor, width, height, button: element.matches("button") };
  });
  assert.doesNotMatch(style.borderTopStyle, /^(inset|outset)$/, String(locator));
  if (style.button) assert.equal(style.cursor, "pointer", String(locator));
  else assert.ok(style.height >= 24, `${locator} is only ${style.height}px tall`);
  return style;
}

async function netlist({ page, mount }) {
  const el = selector => page.locator(selector);
  await el("#toggleProcessLogButton").press("Enter");
  const level = await control(el("#processLogLevelFilter"));
  const phase = await control(el("#processLogPhaseFilter"));
  assert.equal(level.height, phase.height);
  await page.keyboard.press("Escape");

  await importDesign(page, "controls.v", "module top(input a, output y); BUF demo(.A(a),.Y(y)); endmodule");
  await mount.locator('[data-node-id="cell:demo"] .node-shape').first().click();
  await el("#editCellDefinitionButton").click();
  await control(el("#cellDefinitionDisplayName"));
  await control(el("#cellDefinitionGateKind"));
  await control(el("[data-cell-config-pin]").first());
  await page.keyboard.press("Escape");

  const pads = Array.from({ length: 510 }, (_, i) => `wire n${i}; BUF b${i}(.A(a),.Y(n${i}));`).join("\n");
  await importDesign(page, "overview.v", `module top(input a,output y);
    leaf child(.a(a),.y(y)); ${pads}
    endmodule
    module leaf(input a,output y); assign y = a; endmodule`);
  const action = mount.getByRole("button", { name: /Open Hierarchy Overview/ });
  const { width, height } = await control(action);
  assert.ok(width < (await mount.boundingBox()).width * 0.75, "Overview stretched to the width of the hint");
  assert.ok(height >= 24);
  await action.press("Enter");
  await el("#workspaceMode").filter({ hasText: "Hierarchy Overview" }).waitFor();
  await mount.locator('[data-node-id="cell:child"]').waitFor();

  await el("#compareButton").click();
  await control(el("#leftModuleSelect"));
  await control(el("#rightModuleSelect"));
  await el("#leftModuleSelect").selectOption("top");
  await el("#rightModuleSelect").selectOption("leaf");
  await el("#applyCompareButton").click();
  // Compare can fold the mode text into its compact summary.
  const waitPair = text => el("#workspaceMode").filter({ hasText: text }).waitFor({ state: "attached" });
  await waitPair("A: Search-first · B: Whole");
  await page.setViewportSize({ width: 800, height: 600 });
  const left = el("#leftSchematicMount .search-first-empty");
  const compact = left.getByRole("button", { name: "Open Hierarchy Overview (1 submodule)" });
  await control(compact);
  assert.ok(await left.evaluate(node => node.scrollWidth <= node.clientWidth), "Overview overflows the Compare pane");
  await compact.click();
  await waitPair("A: Hierarchy Overview · B: Whole");
  await el('#leftSchematicMount [data-node-id="cell:child"]').waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });
  await el("#showPathButton").click();
  await control(el("#pathSide"));
}

async function aig({ page }) {
  const el = selector => page.locator(selector);
  await el("#fileMenu > summary").click();
  await el("#pasteAigButton").click();
  await control(el("[data-aig-input-view]"));
  await page.keyboard.press("Escape");
  await el("#fileMenu > summary").click();
  await el("#aigExampleButton").click();
  const cancel = await control(el("#aigExampleDialog").getByRole("button", { name: "Cancel" }));
  const open = await control(el("#aigExampleStart"));
  assert.notEqual(open.backgroundColor, cancel.backgroundColor);
  assert.equal(open.height, cancel.height);
  await el("#aigExampleStart").click();
  await el("#sourceBadge").filter({ hasText: "aig_structure_demo.blif" }).waitFor();
  await el("#settingsMenu > summary").click();
  await control(el('[data-domain-policy="fanoutThreshold"]'));
  await page.keyboard.press("Escape");
  await el('[data-aig-nav-tab="analysis"]').click();
  await el('[data-aig-analysis-category="block"]').click();
  await control(el('[data-aig-filter="structureType"]'));
  await el('[data-aig-nav-tab="objects"]').click();
  await el("#domainNavigator [data-aig-select]").first().click();
  await el('[data-aig-filter="query"]').fill("missing_object");
  await control(el("[data-aig-show-selection]"));
  await el("[data-aig-show-selection]").click();
  assert.equal(await el('[data-aig-filter="query"]').inputValue(), "");
}

await runInspectorCases({ run: netlist }, { run: aig, viewport: { width: 1680, height: 900 } });
console.log("Verified workbench fields, keyboard Overview activation and AIG dialog and panel controls.");
