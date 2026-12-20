import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";
import { importDesign, readFailureLog } from "./inspector_test_helpers.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const extraCells = Array.from({ length: 510 }, (_, index) =>
  `wire unused${index}; BUF c${index}(.A(spare),.Y(unused${index}));`).join("\n");
const source = `
module top(input [7:0] a, input [3:0] b, output [7:0] y);
  mid left(.D({a[7:4],b}), .Q(y));
  mid right(.D(a), .Q());
  large large_i(.d(a[0]), .q());
  MISSING missing(.A(a),.Z());
endmodule
module mid(input [7:0] D, output [7:0] Q);
  leaf u0(.D(D),.Q(Q));
endmodule
module leaf(input [7:0] D, output [7:0] Q);
  assign Q = D;
endmodule
module reference(input a, output y);
  BUF x(.A(a), .Y(y));
endmodule
module large(input d, input spare, output q);
  BUF first(.A(d),.Y(q));
  ${extraCells}
endmodule
`;

const result = await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/src/app/pin_hierarchy_workspace.js", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/function confirmPinHierarchyWorkspace\([^)]*\) \{/, `$&
      if (target.kind === "module" && globalThis.failBodyNavigation)
        throw new Error("Child unavailable", { cause: new Error("Injected child check") });`);
    await route.fulfill({ response, body });
  });
  await page.goto(url);
  await page.locator("#schematicMount svg").waitFor();
  await page.locator("#fileInput").setInputFiles({
    name: "pin_hierarchy.v", mimeType: "text/plain", buffer: Buffer.from(source)
  });
  const single = "#schematicMount";
  const node = (mount, id) => page.locator(`${mount} [data-node-id="${id}"]`);
  const pin = (mount, instance, name) => node(mount, `cell:${instance}`).locator(`circle[data-pin-name="${name}"]`).first();
  const selectedPort = mount => page.locator(`${mount} [data-port-name="D"].is-selected`);
  const waitContext = value => page.waitForFunction(label =>
    document.querySelector("#moduleHierarchyCurrent").textContent === label, value);

  await pin(single, "left", "D").dblclick();
  await waitContext("mid @ left");
  await selectedPort(single).waitFor();
  await selectedPort(single).locator(".node-shape").dblclick();
  await waitContext("top");
  await node(single, "cell:left").locator('circle[data-pin-name="D"].is-selected').waitFor();
  assert.ok(await page.locator(`${single} .edge.is-selected`).count() > 0);
  await page.keyboard.press("Alt+ArrowLeft");
  await waitContext("mid @ left");
  await selectedPort(single).waitFor();
  await page.keyboard.press("Alt+ArrowRight");
  await waitContext("top");
  await node(single, "cell:left").locator('circle[data-pin-name="D"].is-selected').waitFor();

  await page.locator("#fitButton").click();
  await pin(single, "missing", "A").dblclick();
  await page.waitForFunction(() => document.querySelector("#statusBar").textContent.includes("implementation is available for this blackbox pin"));
  await waitContext("top");
  await page.locator("#toggleProcessLogButton").click();
  const row = page.locator("#processLogList li").filter({ hasText: "No implementation is available for this blackbox pin" }).last();
  await row.locator("summary").click();
  const warning = JSON.parse(await row.locator("details[open] pre").innerText());
  assert.equal(warning.operation, "hierarchy.step");
  assert.equal(warning.code, "hierarchy.pin-unresolved");
  assert.equal(warning.moduleName, "top");
  assert.equal(warning.pinName, "A");
  assert.equal(warning.reason, "blackbox");
  const download = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  let contents = "";
  for await (const chunk of await (await download).createReadStream()) contents += chunk.toString("utf8");
  const entries = contents.trim().split("\n").map(JSON.parse);
  assert.deepEqual(entries.filter(entry => entry.details?.code === warning.code).map(entry => entry.details), [warning]);
  assert.equal(contents.includes(source), false);
  await page.locator("#toggleProcessLogButton").click();

  await page.locator("#fitButton").click();
  await pin(single, "large_i", "d").dblclick();
  await waitContext("large @ large_i");
  await page.locator(`${single} [data-port-name="d"].is-selected`).waitFor();
  await node(single, "cell:first").waitFor();
  assert.equal(await node(single, "cell:c509").count(), 0);
  await page.locator(`${single} [data-port-name="d"] .node-shape`).dblclick();
  await waitContext("top");
  await node(single, "cell:large_i").waitFor();

  await page.locator("#compareButton").click();
  await page.locator("#leftModuleSelect").selectOption("top");
  await page.locator("#rightModuleSelect").selectOption("reference");
  await page.locator("#applyCompareButton").click();
  const left = "#leftSchematicMount", right = "#rightSchematicMount";
  await node(right, "cell:x").waitFor();
  const opposite = await page.locator(`${right} svg`).elementHandle();
  await pin(left, "left", "D").dblclick();
  await selectedPort(left).waitFor();
  assert.equal(await page.locator("#leftModuleSelect").inputValue(), "mid");
  assert.equal(await page.locator("#rightModuleSelect").inputValue(), "reference");
  assert.equal(await opposite.evaluate(svg => svg.isConnected), true);
  await selectedPort(left).locator(".node-shape").dblclick();
  await node(left, "cell:left").locator('circle[data-pin-name="D"].is-selected').waitFor();
  assert.equal(await page.locator("#leftModuleSelect").inputValue(), "top");
  await page.keyboard.press("Alt+ArrowLeft");
  await selectedPort(left).waitFor();
  assert.equal(await page.locator("#leftModuleSelect").inputValue(), "mid");
  await page.locator("#leftModuleSelect").selectOption("top");
  await page.locator("#rightModuleSelect").selectOption("mid");
  await page.locator("#applyCompareButton").click();
  await page.locator(`${right} [data-port-name="D"] .node-shape`).dblclick();
  const chooser = page.getByRole("dialog", { name: "Choose a parent occurrence" });
  await chooser.waitFor();
  await chooser.getByRole("button", { name: "top / right" }).click();
  await node(right, "cell:right").locator('circle[data-pin-name="D"].is-selected').waitFor();
  assert.equal(await page.locator("#rightModuleSelect").inputValue(), "top");
  await page.evaluate(() => { globalThis.failBodyNavigation = true; });
  await node(left, "cell:left").locator(".node-shape").dblclick();
  const failure = await readFailureLog(page, "error", "Hierarchy step failed: Child unavailable", 1);
  const [details] = failure.visible;
  assert.equal(details.code, "hierarchy.step-failed");
  assert.equal(details.operation, "hierarchy.step");
  assert.equal(details.side, "left");
  assert.equal(details.nodeId, "cell:left");
  assert.equal(details.targetModuleName, "mid");
  assert.ok(details.requestId && details.documentId && details.error.stack);
  assert.equal(details.error.cause.message, "Injected child check");
  assert.deepEqual(failure.entries.filter(item => item.level === "error").map(item => item.details), [details]);
  assert.equal(await page.locator("#leftModuleSelect").inputValue(), "top");
  await node(left, "cell:left").waitFor();
  await node(right, "cell:right").waitFor();

  await page.locator("#compareButton").click();
  const padding = Array.from({ length: 2000 }, (_, index) => `filler f${index}();`).join("\n");
  await importDesign(page, "partial.v", `module mid(input a,output y); leaf g(.a(a),.y(y)); endmodule
    module leaf(input a,output y); BUF w(.A(a),.Y(y)); endmodule
    module filler(); endmodule
    module top(input a,output y,z); mid first(.a(a),.y(y)); ${padding} mid last(.a(a),.y(z)); endmodule`);
  const body = node(single, "cell:g").locator(".node-shape");
  await body.dblclick();
  await chooser.getByText(/Other parent instances may exist/).waitFor();
  await chooser.getByRole("button", { name: "Cancel" }).click();
  await waitContext("mid");
  await body.dblclick();
  await chooser.getByRole("button", { name: "top / first" }).click();
  await waitContext("leaf @ first / g");
  await node(single, "cell:w").waitFor();
  await page.keyboard.press("Alt+ArrowLeft");
  await waitContext("mid");
  await body.waitFor();
  await pin(single, "g", "a").dblclick();
  await chooser.getByText(/Other parent instances may exist/).waitFor();
  await chooser.getByRole("button", { name: "Cancel" }).click();
  await waitContext("mid");
  await importDesign(page, "complete.v", `module mid(input a,output y); leaf g(.a(a),.y(y)); endmodule
    module leaf(input a,output y); BUF w(.A(a),.Y(y)); endmodule
    module top(input a,output y,z); mid first(.a(a),.y(y)); mid last(.a(a),.y(z)); endmodule`);
  await page.locator("#statusBar").filter({ hasText: "Loaded complete.v" }).waitFor();
  await page.locator("#timingInput").setInputFiles({ name: "occurrence.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ module: "top", points: {
      "first/g/w/Y": { slack: -1 }, "last/g/w/Y": { slack: -9 }
    } })) });
  await page.locator("#statusBar").filter({ hasText: "Loaded timing occurrence.json" }).waitFor();
  const chooseLast = async () => {
    await pin(single, "g", "a").dblclick();
    await chooser.getByRole("button", { name: "top / last" }).click();
    await waitContext("leaf @ last / g");
    await node(single, "cell:w").locator(".timing-badge").filter({ hasText: "-9.000" }).waitFor();
  };
  await chooseLast();
  await page.locator("#fileMenu > summary").click();
  const saved = page.waitForEvent("download");
  await page.locator("#saveGoldenButton").click();
  assert.deepEqual(JSON.parse(await readFile(await (await saved).path(), "utf8")).layoutOptions.display.occurrenceContext,
    { rootModuleName: "top", occurrencePath: ["last", "g"] });
  await page.keyboard.press("Alt+ArrowLeft");
  await waitContext("mid");
  await chooseLast();
  await node(single, "input:a").locator(".node-shape").dblclick();
  await waitContext("mid @ last");
  await pin(single, "g", "a").waitFor();
  assert.deepEqual(errors, []);
  return { single: true, compare: true, history: true, warning: warning.code };
}, { root, chromium, executablePath: process.env.NGB_CHROME || process.env.NGB_BROWSER_PATH });

console.log(JSON.stringify(result));
