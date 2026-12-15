import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runAttributeTest } from "./inspector_attribute_helpers.mjs";

const names = `module names(input constructor, output y);
  // net: y, type = attr, tag=single_value
  BUF u(.A(constructor),.Y(y));
endmodule
module peer(input a, output y);
  // net: y, type = attr, tag=peer_value
  BUF v(.A(a),.Y(y));
endmodule`;
const span = `module span(input [63:0] data, input [63:0] mask, output [63:0] y, output [7:0] part);
  // net: data[12], type = attr, tag=inside
  // net: data[2], type = attr, tag=outside
  // net: data[17:10], type = attr, tag=overlap
  wire [63:0] a, b, c;
  assign a=data^mask;
  assign b=a+mask;
  assign c=b<<2;
  assign y=c|data;
  assign part=data[15:8]^mask[7:0];
endmodule`;
const aliases = `module aliases(input a, output y);
  // net: raw, type = attr, keep=true
  // net: alias_w, type = attr, keep=false
  wire raw, alias_w;
  assign alias_w=raw;
  BUF u(.A(a),.Y(raw));
  BUF v(.A(alias_w),.Y(y));
endmodule`;

// Inject a failing fact read, not a replacement inspection result. The production
// query still decides how to isolate the error and retain the other sections.
async function injectReadFailure(route) {
  const response = await route.fetch();
  const source = (await response.text()).replace("export function inspectNetAttributes(", "function queryAttributes(");
  await route.fulfill({ response, body: source + `
    export function inspectNetAttributes(graph, selection, ...options) {
      const fault = globalThis.attributeReadFault;
      if (fault === "pair" && selection === "y") {
        graph = { ...graph, aliases: [{ nodeId: "broken-pair", lhs: "y", rhs: "a",
          lhsRange: { signalId: "y", left: 0, right: 0 }, rhsRange: { signalId: "a", left: 1, right: 0 } }] };
      } else if (fault && selection === "y") {
        graph = new Proxy(graph, {
          get(target, key) {
            if (key !== "netAttributes") return target[key];
            globalThis.attributeFaultCount++;
            if (fault === "cancel") throw new DOMException("User cancelled", "AbortError");
            throw Object.assign(new Error("Cannot read attributes", { cause: new Error("Missing attribute index") }),
              { code: "TEST_ATTRIBUTE_READ" });
          }
        });
      }
      return queryAttributes(graph, selection, ...options);
    }
  ` });
}

await runAttributeTest(async ({ page, inspector, attributes, tab, load, compare, errors }) => {
  const single = page.locator("#schematicMount");
  async function selectWire(name, mount = single) {
    const strokes = mount.locator(`.edge[data-net="${name}"] .wire-hit-area`);
    await strokes.first().waitFor({ state: "attached" });
    const point = await strokes.evaluateAll(items => {
      const wire = items.reduce((a, b) => a.getTotalLength() > b.getTotalLength() ? a : b);
      const center = wire.getPointAtLength(wire.getTotalLength() / 2).matrixTransform(wire.getScreenCTM());
      return { x: center.x, y: center.y };
    });
    await page.mouse.click(point.x, point.y);
    assert.deepEqual(errors, [], "selecting " + name + " raised an uncaught error");
    const label = inspector.locator("[data-selection-label]");
    await label.filter({ hasText: name }).waitFor();
    assert.equal(await label.innerText(), name);
    await tab("attributes");
    return attributes.innerText();
  }

  await load("names", names);
  assert.match(await selectWire("y"), /single_value/);
  assert.doesNotMatch(await selectWire("constructor"), /single_value|unavailable/i);

  await load("span", span);
  const branch = await selectWire("data[15:8]");
  assert.match(branch, /8 bits/);
  assert.match(branch, /inside/);
  assert.match(branch, /data\[17:10\] · line 4 · Selected data\[15:10\]/);
  assert.doesNotMatch(branch, /outside/);
  assert.match(await selectWire("data[63:0]"), /64 bits/);
  const valuesFor = target => attributes.locator(".attribute-list dt").filter({ hasText: target })
    .evaluateAll(rows => rows.map(row => row.nextElementSibling.innerText));
  assert.deepEqual(await valuesFor("data[12]"), ["inside"]);
  assert.deepEqual(await valuesFor("data[2]"), ["outside"]);

  await load("aliases", aliases);
  const folded = await selectWire("alias_w");
  assert.match(folded, /Declaration[^]*false[^]*Folded alias[^]*true/);
  assert.doesNotMatch(folded, /Multiple values|alias_w\[0\]|raw\[0\]/);
  assert.deepEqual(await valuesFor("raw"), ["true"]);
  assert.deepEqual(await valuesFor("alias_w"), ["false"]);
  const showAliases = page.locator("#showAliasesInput");
  for (const menu of await showAliases.locator("xpath=ancestor::details").all()) {
    if (!await menu.evaluate(element => element.open)) await menu.locator(":scope > summary").click();
  }
  await showAliases.check();
  if (await page.locator("#settingsMenu").evaluate(element => element.open)) await page.locator("#settingsMenu > summary").click();
  await single.locator('.node[data-kind="assign"]').first().waitFor();
  await page.locator("#fitButton").click();
  const visibleAlias = await selectWire("alias_w");
  assert.match(visibleAlias, /false/);
  assert.doesNotMatch(visibleAlias, /true|Folded alias/);
  const visibleDriver = await selectWire("raw");
  assert.match(visibleDriver, /true/);
  assert.doesNotMatch(visibleDriver, /false/);

  await load("names", names);
  await compare();
  const right = page.locator("#rightSchematicMount");
  const left = page.locator("#leftSchematicMount");
  assert.match(await selectWire("y", left), /single_value/);
  const setFault = mode => page.evaluate(mode => {
    globalThis.attributeFaultCount = 0;
    globalThis.attributeReadFault = mode;
  }, mode);
  await setFault("cancel");
  await selectWire("y", right);
  assert.ok(await page.evaluate(() => globalThis.attributeFaultCount > 0));
  await setFault("error");
  for (let i = 0; i < 2; i++) {
    const failed = await selectWire("y", right);
    assert.match(failed, /Attributes unavailable/i);
    assert.doesNotMatch(failed, /single_value|peer_value|No attributes/i);
  }
  assert.ok(await page.evaluate(() => globalThis.attributeFaultCount >= 2));
  await tab("connections");
  await inspector.locator("[data-object-connections]").filter({ hasText: "v.Y" }).waitFor();
  await setFault(null);
  const recovered = await selectWire("y", right);
  assert.match(recovered, /peer_value/);
  assert.doesNotMatch(recovered, /single_value|unavailable/i);

  await setFault("pair");
  for (let i = 0; i < 2; i++) {
    const partial = await selectWire("y", right);
    assert.match(partial, /Some attributes are unavailable/);
    assert.match(partial, /peer_value/);
    assert.doesNotMatch(partial, /single_value/);
  }
  await setFault(null);
  assert.doesNotMatch(await selectWire("y", right), /unavailable/i);

  if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
  const partialCode = "netlist.attributes-partial";
  const partialWarning = page.locator("#processLogList li.level-warning").filter({ hasText: partialCode });
  await partialWarning.first().waitFor();
  assert.equal(await partialWarning.count(), 1);
  await partialWarning.locator("summary").click();
  const partialDetails = JSON.parse(await partialWarning.locator("pre").innerText());
  assert.equal(partialDetails.operation, "netlist.inspector.attributes");
  assert.equal(partialDetails.side, "right");
  assert.equal(partialDetails.sessionId, "compare:right");
  assert.equal(partialDetails.netName, "y");
  assert.equal(partialDetails.reason, "interval.record-invalid");
  assert.equal(partialDetails.error.code, "ATTRIBUTE_ALIAS_INCOMPLETE");
  assert.equal(partialDetails.error.diagnostics[0].recordId, "broken-pair");
  assert.match(partialDetails.error.stack, /inspection_attributes\.js/);
  const code = "netlist.attributes-unavailable";
  const warning = page.locator("#processLogList li.level-warning").filter({ hasText: code });
  await warning.first().waitFor();
  assert.equal(await warning.count(), 1);
  await warning.locator("summary").click();
  const details = JSON.parse(await warning.locator("pre").innerText());
  assert.equal(details.operation, "netlist.inspector.attributes");
  assert.equal(details.code, code);
  assert.equal(details.side, "right");
  assert.equal(details.moduleName, "peer");
  assert.equal(details.netName, "y");
  assert.equal(details.sessionId, "compare:right");
  assert.ok(details.documentId && details.documentRevision != null && details.outcome);
  assert.equal(details.error.code, "TEST_ATTRIBUTE_READ");
  assert.equal(details.error.cause.message, "Missing attribute index");
  assert.match(details.error.stack, /inspection_attributes\.js/);
  const download = page.waitForEvent("download");
  await page.locator("#exportProcessLogButton").click();
  const log = (await readFile(await (await download).path(), "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  const failures = log.filter(entry => entry.details?.code === code);
  assert.deepEqual(log.filter(entry => entry.details?.code === partialCode).map(entry => entry.details), [partialDetails]);
  assert.deepEqual(failures.map(entry => entry.details), [details]);
  assert.equal(failures[0].phase, "navigation");
}, {
  timeout: 10000,
  beforeNavigation: page => page.route("**/src/analysis/inspection_attributes.js", injectReadFailure)
});

console.log("Inspector attribute selection, ranges, alias origins, Compare recovery and Log/JSONL passed.");
