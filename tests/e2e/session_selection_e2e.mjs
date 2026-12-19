import assert from "node:assert/strict";
import { importDesign, readFailureLog, runInspectorCases } from "./inspector_test_helpers.mjs";

const key = "netlistGraphBuilder.session.v2";
const source = `module top(input [3:0] a, output y);
  wire n;
  BUF u_small(.A(a[1]), .Y(n));
  mid left(.D(n), .Q(y));
endmodule
module mid(input D, output Q); BUF inside_mid(.A(D), .Y(Q)); endmodule`;

async function selected({ page, mount }) {
  const cell = mount.locator('[data-node-id="cell:u_small"]');
  const search = page.locator("#searchInput");
  const camera = () => mount.locator(".schematic-content").evaluate(node => {
    const { a, b, c, d, e, f } = node.getCTM();
    return [a, b, c, d, e, f];
  });
  const checkCamera = async before => {
    const after = await camera();
    assert.ok(after.every((value, i) => Math.abs(value - before[i]) < 1e-5),
      `Selection recovery moved the camera from [${before}] to [${after}]`);
  };
  const check = async selector => {
    await mount.locator(selector).first().waitFor();
    const before = await camera();
    await page.reload();
    await mount.locator(selector).first().waitFor();
    await checkCamera(before);
    assert.ok(await page.locator("#moduleBackButton").isDisabled(), "Restoring selection must not add history");
  };
  await importDesign(page, "selected.v", source);
  await cell.waitFor();
  await search.fill("u_small");
  await page.locator("#searchResults [data-search-index]").first().click();
  await check('[data-node-id="cell:u_small"].is-selected');
  assert.equal(await search.inputValue(), "u_small");
  await mount.locator('.edge[data-net="n"]').first().dispatchEvent("pointerdown", { button: 0 });
  await check('.edge.is-selected[data-net="n"]');
  const pin = mount.locator('[data-node-id="cell:left"] circle[data-pin-name="D"]').first();
  await pin.dblclick();
  await check('[data-port-name="D"].is-selected');
  assert.equal(await page.locator("#moduleHierarchyCurrent").textContent(), "mid @ left");
  await mount.locator('[data-port-name="D"].is-selected .node-shape').dblclick();
  await check('[data-node-id="cell:left"] circle[data-pin-name="D"].is-selected');
  await search.fill("a[1]");
  await page.locator("#searchResults .search-result").filter({ has: page.locator(".search-result-kind", { hasText: "net" }) })
    .locator("[data-search-index]").first().click();
  await check(".edge.is-selected");
  const snapshot = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), key);
  assert.equal(snapshot.selectedObjectRef.localId, "a[1]");
  assert.equal(snapshot.selectedObjectRef.kind, "net");
  assert.ok(!Object.hasOwn(snapshot, "debug"));
  // Replay the same saved camera for both corruptions, independent of any
  // viewport changes made while opening the previous run's Process Log.
  await page.addInitScript(({ key, snapshot }) => {
    snapshot.selectedObjectRef.localId = sessionStorage.getItem("testInvalidSelection");
    sessionStorage.setItem(key, JSON.stringify(snapshot));
  }, { key, snapshot });
  const before = await camera();
  for (const localId of [null, "a[99:1]"]) {
    if (localId) await page.evaluate(id => sessionStorage.setItem("testInvalidSelection", id), localId);
    await page.reload();
    await cell.waitFor();
    await checkCamera(before);
    assert.equal(await mount.locator(".is-selected").count(), 0);
    const { visible: [record], entries } = await readFailureLog(page, "warning", "Saved selection could not be restored", 1);
    assert.equal(record.code, "session.selection-unavailable");
    assert.equal(record.moduleName, "top");
    assert.equal(record.operation, "session.restore");
    if (localId) assert.equal(record.reason, "net-range-outside-declaration");
    else assert.match(record.error.stack, /localId/);
    assert.deepEqual(entries.filter(entry => entry.details?.code === record.code).map(entry => entry.details), [record]);
  }
}

async function escapedPort({ page, mount }) {
  await importDesign(page, "escaped.v", "module top(input a, input \\input:a , output y);" +
    " AND u(.A(a),.B(\\input:a ),.Y(y)); endmodule");
  const selected = mount.locator('[data-node-id="input:input:a"]');
  await selected.locator(".node-shape").click();
  await mount.locator('[data-node-id="input:input:a"].is-selected').waitFor();
  await page.reload();
  await mount.locator('[data-node-id="input:input:a"].is-selected').waitFor();
  assert.equal(await mount.locator('[data-node-id="input:a"].is-selected').count(), 0);
  assert.equal(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)).selectedObjectRef.localId, key), "input:a");
}

await runInspectorCases({ run: selected }, { run: escapedPort });
console.log("Selection restoration preserved Single camera, query, pin, net, bus bit and history");
