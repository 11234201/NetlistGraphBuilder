import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { assertSelectedNode, importDesign, runInspectorCases } from "./inspector_test_helpers.mjs";

// Verify the hit, copied value and selection scope independently.
async function openFixture({ page, mount }, key) {
  const name = `identity_${key}.v`;
  const source = await readFile(new URL(`../fixtures/multibit/${name}`, import.meta.url), "utf8");
  await importDesign(page, name, source);
  await page.locator("#statusBar").filter({ hasText: `Loaded ${name}:` }).waitFor();
  const output = key === "a" ? "y [7:0]" : key.startsWith("b") ? "y [3:0]" : "z [7:0]";
  await mount.locator(`[data-kind="output"][data-label="${output}"]`).waitFor();
  assert.equal(await page.locator("#netlistConnectionModeSelect").inputValue(), "bus");
  await page.locator("#fitButton").click();
  await page.evaluate(() => {
    window.copies = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => window.copies.push(text) } });
  });
}

// Adjacent branches can cover the exact center of a short trunk. Probe nearby pixels
// only inside the intended SVG hit area, never a rail's tap or common lead.
async function clickPath(page, paths, role) {
  const point = await paths.evaluateAll(elements => {
    for (const path of elements) {
      const owner = path.closest(".edge,.node");
      for (const f of [0.5, 0.35, 0.65, 0.2, 0.8, 0.1, 0.9]) {
        const center = path.getPointAtLength(path.getTotalLength() * f).matrixTransform(path.getScreenCTM());
        for (const [dx, dy] of [[0, 0], [0, -2], [0, 2], [-2, 0], [2, 0]]) {
          const x = center.x + dx, y = center.y + dy;
          const hit = document.elementFromPoint(x, y);
          if (hit?.closest(".edge,.node") !== owner || hit.closest("[data-bus-tap-net],[data-bus-common-net]")) continue;
          if (hit === path || hit.matches(".wire,.node-shape")) return { x, y };
        }
      }
    }
    return null;
  });
  assert.ok(point, `No visible hit for ${role}`);
  await page.mouse.click(point.x, point.y);
}

async function inspect({ page, inspector, panel }, key, role) {
  const summary = inspector.locator("[data-inspector-summary]");
  assert.equal(await summary.locator(".inspector-object-scope").innerText(), "Single · t");
  const title = await summary.locator("[data-selection-label]").innerText();
  const stats = await summary.locator("dt").evaluateAll(keys =>
    Object.fromEntries(keys.map(dt => [dt.innerText, dt.nextElementSibling.innerText])));
  const disclosure = panel.locator(".connection-adapter-details:not([open])");
  if (await disclosure.count()) {
    assert.equal(await disclosure.locator("tbody tr").count(), 0, "Closed mappings stay unmounted");
    await disclosure.locator("summary").click();
    await panel.locator("[data-bus-mapping] tbody tr").first().waitFor();
  }
  const mapping = await panel.locator("[data-bus-mapping] tbody tr").evaluateAll(rows =>
    rows.map(row => Array.from(row.cells, cell => cell.textContent.trim())));
  const sources = await panel.locator("[data-signal-sources] tbody tr").evaluateAll(rows =>
    rows.map(row => Array.from(row.cells, cell => cell.textContent.trim())));
  await summary.locator("[data-inspector-copy]").click();
  const copies = await page.evaluate(() => window.copies.splice(0));
  assert.equal(copies.length, 1, `${key}/${role}: one clipboard write per click`);
  const [copy] = copies;
  assert.ok(copy);
  await page.locator('[data-inspector-tab="attributes"]').click();
  const attributes = inspector.locator("[data-object-attributes]");
  const attrs = (await attributes.innerText()).replace(/\s+/g, " ").trim();
  const tags = await attributes.locator("[data-attribute-index] + dd").allTextContents();
  await page.locator('[data-inspector-tab="connections"]').click();
  const record = { key, role, title, copy, stats, mapping, attrs, tags, sources };
  console.log(JSON.stringify(record));
  return record;
}

function probes(context, key) {
  const { page, mount } = context;
  async function wire(role, net, width) {
    const edge = mount.locator(`.edge[data-net=${JSON.stringify(net)}]`);
    await clickPath(page, edge.locator(".wire-hit-area"), role);
    assert.ok(await edge.and(mount.locator(".is-selected")).count(), `${key}/${role}: selected wire`);
    const result = await inspect(context, key, role);
    assert.equal(result.stats.Width, `${width} bits`);
    return result;
  }
  async function named(net, width) {
    const result = await wire(net, net, width);
    assert.equal(result.title, net);
    assert.equal(result.copy, net);
    return result;
  }
  async function adapter(kind) {
    const node = mount.locator(`.node.bus-adapter.${kind}`);
    const common = await node.locator("[data-bus-common-net]").getAttribute("data-bus-common-net");
    await clickPath(page, node.locator(".node-shape"), kind);
    await assertSelectedNode(mount, await node.getAttribute("data-node-id"));
    const body = await inspect(context, key, kind);
    assert.equal(body.stats.Kind, kind === "split" ? "Bus Split" : "Bus Join");
    assert.equal(body.stats["Bus width"], "8 bits");
    assert.ok(body.mapping.some(([, bits]) => bits === "[7:0]"));
    const trunk = await wire(kind + " trunk", common, 8);
    assert.deepEqual(trunk.mapping, body.mapping);
    return { trunk, body };
  }
  return { wire, named, adapter };
}

function checkTap(body, range, name) {
  assert.ok(body.mapping.some(([, bits, signal]) => bits === range && signal === name),
    `${body.key}/${body.role}: ${range} → ${name}`);
}

async function chain(context, { named, adapter }) {
  const { page, mount, panel, inspector } = context;
  const add = mount.locator('.node[data-operator-family="ADD"]');
  const id = await add.getAttribute("data-node-id");
  await add.click();
  await assertSelectedNode(mount, id);
  const cell = await inspect(context, "a", "adder");
  assert.equal(cell.title, "sum");
  assert.match(cell.attrs, /a \+ b/);
  const output = panel.locator(".pin-signal-table tbody tr").filter({ has: page.getByText("Y", { exact: true }) });
  assert.match(await output.innerText(), /sum\[7:0\]/);
  const split = await adapter("split");
  assert.equal(split.trunk.title, "sum[7:0]");
  assert.equal(split.trunk.stats.Kind, "Net");
  for (const record of [split.trunk, split.body]) {
    assert.equal(record.copy, "sum[7:0]");
    assert.deepEqual(record.tags.sort(), ["high_only", "real_sum", "real_y"]);
    assert.match(record.attrs, /Declaration sum\[7:0\]/);
    assert.match(record.attrs, /a \+ b/);
  }
  checkTap(split.body, "[3:0]", "y[7:4]");
  const high = await named("y[7:4]", 4);
  assert.equal(high.stats.Kind, "Net slice");
  assert.deepEqual(high.sources[0].slice(0, 2), ["sum[3:0]", "y[7:4]"]);
  assert.deepEqual(high.tags.sort(), ["real_sum", "real_y"]);
  assert.match(high.attrs, /a \+ b/);
  const low = await named("y[3:0]", 4);
  assert.deepEqual(low.tags, ["real_y"]);
  assert.doesNotMatch(low.attrs, /a \+ b/);
  const join = await adapter("join");
  checkTap(join.body, "[7:4]", "y[7:4]");
  checkTap(join.body, "[3:0]", "y[3:0]");
  assert.equal(join.trunk.title, "y[7:0]");
  assert.equal(join.trunk.stats.Kind, "Net");
  for (const record of [join.trunk, join.body]) {
    assert.equal(record.copy, "y[7:0]");
    assert.match(record.attrs, /Applies to y\[7:4\]/);
    assert.deepEqual(record.sources, [["sum[3:0]", "y[7:4]", "0–3"], ["c[3:0]", "y[3:0]", "4–7"]]);
  }
  assert.deepEqual(join.trunk.tags.sort(), ["real_sum", "real_y"]);
  // Follow the scoped driver link back to the same adder as the original canvas click.
  const driver = panel.locator("[data-expression-drivers] tbody tr");
  assert.equal(await driver.count(), 1);
  assert.match(await driver.innerText(), /y\[7:4\]/);
  await driver.locator('[data-selection-target-id^="cell:"]').click();
  await assertSelectedNode(mount, id);
  assert.equal(await inspector.locator("[data-selection-label]").innerText(), "sum");
}

async function truncation(key, { named, adapter }) {
  const split = await adapter("split");
  const y = await named("y[3:0]", 4);
  if (key.startsWith("b")) {
    assert.equal(split.trunk.stats.Kind, "Expression result");
    assert.equal(split.trunk.copy, "a + b");
    assert.notEqual(split.trunk.title, "y[3:0]");
    assert.match(y.attrs, /a \+ b/);
    assert.match(y.attrs, /truncate · 8-bit → 4-bit/);
  } else {
    const z = await named("z", 8);
    assert.equal(z.stats.Coverage, "complete");
    assert.deepEqual(y.tags, ["Y"]);
    assert.deepEqual(z.tags.sort(), ["B", "Z"]);
  }
  checkTap(split.body, "[3:0]", "y[3:0]");
  assert.equal(y.stats.Coverage, "complete");
}

async function fanout({ mount }, { wire, named }) {
  const shared = mount.locator(".edge[data-shared-edge-ids]");
  assert.equal(JSON.parse(await shared.getAttribute("data-shared-edge-ids")).length, 2);
  const result = await wire("shared", await shared.getAttribute("data-net"), 8);
  assert.equal(result.title, "sum[7:0]");
  assert.equal(result.copy, "sum[7:0]");
  assert.equal(result.stats.Drivers, "1");
  assert.equal(result.stats.Loads, "2");
  assert.match(result.attrs, /a \+ b/);
  for (const port of ["y", "z"]) {
    const branch = await named(port, 8);
    assert.equal(branch.stats.Loads, "1");
    assert.match(branch.attrs, /a \+ b/);
  }
}

await runInspectorCases(...["a", "b", "b_explicit", "c", "c_explicit", "d"].map(key => ({
  async run(context) {
    await openFixture(context, key);
    const probe = probes(context, key);
    if (key === "a") await chain(context, probe);
    else if (key === "d") await fanout(context, probe);
    else await truncation(key, probe);
  }
})));
