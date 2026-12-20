import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";
import { readAigArchive } from "./aig_archive.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const demo = await readFile(new URL("../../examples/aig_mapped_names.blif", import.meta.url), "utf8");
const short = ".model m\n.inputs data42 ctrl42\n.outputs out42\n.names data42 ctrl42 out42\n11 1\n.end";

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1480, height: 940 }, acceptDownloads: true,
    permissions: ["clipboard-read", "clipboard-write"] });
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.stack));
  const el = selector => page.locator(selector);
  const idle = () => page.waitForFunction(() => document.querySelector("#cancelDomainImportButton").hidden);
  const apply = async () => {
    await el('#pathPanel [data-path-action="apply"]').click();
    await el("#pathReportDialog[open]").waitFor();
  };
  async function open(name, text) {
    await el("#aigFileInput").setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
    await el("#statusBar").filter({ hasText: "Loaded " + name }).waitFor();
  }
  const action = name => el('#pathReportDialog [data-path-action="' + name + '"]');
  const find = term => el("#pathFind").fill(term);
  const candidates = el("#pathCandidates .path-row");
  async function add(term, match, role, offset = 0) {
    await find(term);
    await candidates.filter({ hasText: match }).nth(offset).locator('[data-path-action="' + role + '"]').click();
  }
  try {
    await page.goto(url);
    await el("#schematicMount svg").waitFor();
    await open("mapped.blif", demo);
    await el('[data-aig-node="n6"]').press("Enter");
    await el("#focusedViewButton").click(); await idle();
    await el("#showPathButton").click();
    for (const term of ["false", "true"]) {
      await find(term);
      await el("#pathCandidates").getByText("No matching endpoints").waitFor();
    }
    await find("N1");
    assert.match(await candidates.first().textContent(), /input_b.*pi.*n2.*Source ID/);
    await add("input_a", /· pi/, "starts");
    await add("n0", /· pi/, "starts", 1);
    assert.match(await el("#pathDraft").innerText(), /2 endpoint references · 1 canonical node/);
    await add("neither", /· po/, "ends");
    await apply();
    assert.match(await el("#pathReportBody").innerText(), /2 endpoint references · 1 canonical node/);
    assert.ok(await action("export").isDisabled());
    await action("close-report").click();
    assert.ok(await el("#exportSvgButton").isDisabled());
    await el('[data-aig-empty="outside"]').getByText("Show full path").click(); await idle();
    assert.equal(await el("[data-aig-node]").count(), 4);
    assert.ok(await el("#exportSvgButton").isEnabled());
    const ready = page.waitForEvent("download");
    await el("#exportSvgButton").evaluate(button => button.click());
    const svg = await readFile(await (await ready).path(), "utf8");
    assert.equal((svg.match(/data-aig-node=/g) || []).length, 4);
    assert.match(svg, /Show Path input boundaries/);
    assert.match(svg, /demo\/input_a.*pi · n1/);
    await el("#moduleBackButton").click(); await idle();
    assert.deepEqual((await readAigArchive(page)).focus.focusedRootNodeIds, ["n6"]);
    await el('[data-aig-empty="outside"]').waitFor();

    await open("short.blif", short);
    await el("#showPathButton").click();
    await add("out42", /· po/, "ends");
    await apply();
    await action("tab-levels").click();
    const rows = el("#pathReportDialog .path-object-name");
    assert.equal(await rows.count(), 4);
    assert.equal(new Set(await rows.allTextContents()).size, 4);
    await action("copy-report").click();
    const copy = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(copy, /out42 · and · n\d+/);
    assert.match(copy, /out42 · po · po0/);
    await el("[data-path-filter]").fill("ctrl42");
    assert.equal(await rows.count(), 1);
    await rows.first().click();
    const id = (await rows.first().textContent()).split(" · ").at(-1);
    await action("locate").click();
    assert.equal(await el("[data-aig-node].is-selected").getAttribute("data-aig-node"), id);

    await el("#aigSearchFirstInput").evaluate(input => { input.checked = true; });
    const names = Array.from({ length: 3000 }, (_, i) => "data_" + i);
    await open("large.blif", ".model large\n.inputs " + names.join(" ") + "\n.outputs y\n.names data_0 data_1 y\n11 1\n.end");
    await el("#showPathButton").click();
    await find("data"); await find("data_99999");
    await el("#pathCandidates").getByText("No matching endpoints").waitFor();
    await add("data_0", /· pi/, "starts");
    await add("y", /· po/, "ends");
    await apply();
    await page.reload();
    await el("#pathPanel[data-enabled]").waitFor({ state: "attached" });
    assert.equal((await readAigArchive(page)).focus.showPath.enabled, true);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });
