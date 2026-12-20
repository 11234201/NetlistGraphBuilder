import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { importDesign } from "./inspector_test_helpers.mjs";

const source = `module top(input a,output y,z);
  mid left(.a(a),.y(y)); mid right(.a(a),.y(z)); endmodule
  module mid(input a,output y); BUF foo(.A(a),.Y(y)); endmodule`;
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });

export async function verifyOccurrenceAppend(page, { command, committed, bodyPoint, scratch }) {
  await importDesign(page, "pair.v", source);
  await page.locator("#statusBar").filter({ hasText: "Loaded pair.v" }).waitFor();
  const run = (...args) => committed(page, ...args);
  await run("compare", "enter");
  const left = page.locator("#leftSchematicMount");
  const point = await bodyPoint(left, "cell:left");
  await page.mouse.dblclick(point.x, point.y);
  await left.locator('[data-node-id="cell:foo"]').waitFor();
  for (const [side, slack] of [["Left", -4.8], ["Right", -9.3]]) {
    const label = side + ".json";
    const text = JSON.stringify({ module: "mid", points: { "foo/Y": { slack } } });
    await page.locator("#compare" + side + "TimingInput").setInputFiles(file(label, text));
    await page.locator("#compare" + side + "TimingStatus").filter({ hasText: label }).waitFor({ state: "attached" });
    await page.locator('[data-compare-side="' + side.toLowerCase() + '"] > header').filter({ hasText: label }).waitFor();
  }
  await run("compare", "sync-viewport", "off");
  await run("viewport", "pan", "37", "15", "--side", "A");
  await run("viewport", "pan", "12", "22", "--side", "B");
  const cameras = async () => Promise.all(["A", "B"].map(side => run("viewport", "get", "--side", side)));
  const before = await cameras();
  async function check(suffix) {
    const results = await run("search", "find", "foo");
    assert.deepEqual(results.map(hit => [hit.side, hit.moduleName, hit.rootModuleName, hit.occurrencePath]),
      [["A", "mid" + suffix, "top" + suffix, ["left"]], ["B", "mid" + suffix, "mid" + suffix, []]]);
    for (const side of ["Left", "Right"]) {
      assert.match(await page.locator("#compare" + side + "TimingStatus").textContent(), new RegExp(side + ".json"));
    }
    // The diagnostic drawer can change the CSS height after a failed import.
    const after = await cameras();
    for (const [side, camera] of after.entries()) {
      for (const key of ["x", "y", "scale"]) {
        assert.ok(Math.abs(camera[key] - before[side][key]) < 1e-6, JSON.stringify({ before, after }));
      }
    }
  }
  await page.locator("#addDesignInput").setInputFiles(file("extra.v", "module extra(input a); endmodule"));
  await page.locator('#leftModuleSelect option[value="extra"]').waitFor({ state: "attached" })
    .catch(async error => { throw new Error(await page.locator("#statusBar").innerText(), { cause: error }); });
  await check("");
  const broken = join(scratch, "broken.v");
  await writeFile(broken, "not a module");
  const rejected = await command(page, "design", "add", broken);
  assert.equal(rejected.status, "failed", JSON.stringify(rejected.error));
  assert.match(rejected.error?.message, /module|import|input|design|parse/i);
  await check("");
  if (await page.locator("#closeProcessLogButton").isVisible()) await page.locator("#closeProcessLogButton").click();
  const same = join(scratch, "pair.v");
  await writeFile(same, source);
  await run("design", "add", same);
  await check(" [pair.v]");
  await run("compare", "exit");
}
