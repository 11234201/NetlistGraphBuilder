import assert from "node:assert/strict";
import { aigPanelCommand } from "./aig_panel_commands.mjs";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runBrowserTest } from "./browser_test_session.mjs";
import { readAigArchive } from "./aig_archive.mjs";

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("../..", import.meta.url));
const file = (name, text) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
const blif = ".model ci\n.inputs n10 x20 node_30 clk 42 n0042\n.outputs out_70\n.names n10 x20 n40\n11 1\n.names n40 node_30 out_70\n11 1\n.end";
const table = 'ci,oldCiLv,newCiLv,score,remark,at_level,rt,slack\nn10,99,5,1.20,"<b> & input",999,888,-42\nx20,8,3,2e-3,,1,2,3\nnode_30,0,2,0.50,multi,0,0,0\nclk,0,0,,,,,\n42,0,1,,,,,\nn0042,0,4,,,,,';

await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(15000);
  const openMenu = async () => {
    const menu = page.locator("#fileMenu");
    if (!await menu.evaluate(el => el.open)) await menu.locator("summary").click();
  };
  const choose = async (id, files) => {
    await openMenu();
    const pending = page.waitForEvent("filechooser");
    await page.locator(`#fileMenu label:has(#${id})`).click();
    await (await pending).setFiles(files);
  };
  const loaded = async (name, attachment) => {
    try {
      await page.waitForFunction(([name, attachment]) => {
        const text = document.querySelector("#statusBar").textContent;
        return text.includes("Loaded " + name) && (!attachment || text.includes(attachment));
      }, [name, attachment]);
    } catch (error) {
      console.error(JSON.stringify(await page.evaluate(() => ({ status: document.querySelector('#statusBar').textContent,
        errors: [...document.querySelectorAll('#processLogList .level-error')].map(item => item.textContent) }))));
      throw error;
    }
    await page.locator("#schematicMount [data-aig-node]").first().waitFor();
  };
  const rows = selector => page.locator(selector + " dt").evaluateAll(items =>
    Object.fromEntries(items.map(item => [item.textContent, item.nextElementSibling.textContent])));
  const select = async label => {
    await page.locator('[data-aig-nav-tab="objects"]').click();
    await page.locator('#domainNavigator [data-aig-select]').filter({ has: page.locator(`span:text-is("${label}")`) }).click();
    await page.locator('[data-aig-inspector-tab="analysis"]').click();
    return rows('[data-aig-inspector-content="analysis"]');
  };
  const geometry = () => page.locator('#schematicMount svg').evaluate(svg => ({
    nodes: [...svg.querySelectorAll('[data-aig-node]')].map(node => [node.getAttribute('data-aig-node'), node.getAttribute('transform'),
      [...node.querySelectorAll('ellipse,polygon,text')].map(item => [item.tagName, ...[...item.attributes].map(attr => [attr.name, attr.value])])]),
    edges: [...svg.querySelectorAll('.aig-edge-path')].map(edge => edge.getAttribute('d'))
  }));
  const download = async id => {
    await openMenu();
    const pending = page.waitForEvent("download");
    await page.locator(id).click();
    return readFile(await (await pending).path(), "utf8");
  };
  const graph = page.locator("#aigGraphSelect");
  const switchGraph = async name => {
    await graph.selectOption(await graph.locator("option").filter({ hasText: name }).getAttribute("value"));
    await loaded(name);
  };
  try {
    await page.goto(url);
    await choose("fileInput", [file("inputs.csv", table), file("ci.blif", blif)]);
    await loaded("ci.blif", "inputs.csv");
    assert.equal((await select("70"))["Topology level"], "7");
    const data = await select("n10");
    assert.equal(data["Input newCiLv"], "5");
    assert.equal(data["Reported AT level"], undefined);
    const fields = page.locator('[data-aig-ci-input] tbody');
    assert.match(await fields.textContent(), /1\.20/);
    assert.match(await fields.textContent(), /<b> & input/);
    assert.equal(await fields.locator("b").count(), 0);
    assert.equal((await select("30"))["Source CI"], "node_30");
    assert.equal((await select("42"))["Source CI"], "42");
    assert.equal((await select("n0042"))["Source CI"], "n0042");
    const firstGeometry = await geometry();
    await choose("levelInput", file("metadata.csv", table.replace("1.20", "9.900").replace("<b> & input", "updated")));
    await loaded("ci.blif", "metadata.csv");
    assert.deepEqual(await geometry(), firstGeometry, "metadata never changes geometry");
    await select("n10");
    assert.match(await fields.textContent(), /9\.900/);

    const rawScore = fields.getByRole("row").filter({ hasText: "score" });
    const scoreCopy = rawScore.getByRole("button", { name: "Copy original value for score" });
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      async writeText() { throw new Error("CI clipboard blocked", { cause: new Error("denied by browser") }); }
    } }));
    try { await scoreCopy.click(); }
    finally { await page.evaluate(() => { delete navigator.clipboard; }); }
    // Warnings stay in the log model until the user opens the panel.
    if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
    const copyFailure = page.locator("#processLogList .level-warning").filter({ hasText: "Select the original field value" });
    await copyFailure.waitFor({ state: "attached" });
    assert.equal(await rawScore.locator(".aig-ci-value").innerText(), "9.900");
    await copyFailure.locator("summary").click();
    const copyDetails = JSON.parse(await copyFailure.locator("pre").innerText());
    assert.equal(copyDetails.operation, "aig.ci.copy");
    assert.equal(copyDetails.code, "aig.ci.copy.failed");
    assert.equal(copyDetails.objectId, await page.locator("[data-aig-inspected-id]").getAttribute("data-aig-inspected-id"));
    assert.equal(copyDetails.fieldIndex, 3);
    assert.ok(copyDetails.documentId && copyDetails.documentRevision && copyDetails.sessionId && copyDetails.viewScopeId);
    assert.match(copyDetails.error.stack, /CI clipboard blocked/);
    assert.equal(copyDetails.error.cause.message, "denied by browser");
    assert.doesNotMatch(JSON.stringify(copyDetails), /9\.900/);
    await page.locator("#closeProcessLogButton").click();

    await choose("levelInput", file("bad_ci.csv", "ci,newCiLv\n30,8"));
    const failure = page.locator('#processLogList .level-error').filter({ hasText: "bad_ci.csv" });
    await failure.waitFor({ state: "attached" });
    if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
    await failure.locator("summary").click();
    const details = JSON.parse(await failure.locator("pre").innerText());
    assert.equal(details.operation, "aig.level.import");
    assert.equal(details.fileName, "bad_ci.csv");
    assert.equal(details.line, 2);
    assert.equal(details.retainedPreviousView, true);
    assert.ok(details.graphId && details.error.stack && details.error.code.startsWith("aig.level"));
    const records = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse);
    assert.deepEqual(records.filter(record => record.details?.operation === "aig.ci.copy").map(record => record.details), [copyDetails]);
    const failures = records.filter(record => record.level === "error" && record.details?.fileName === "bad_ci.csv");
    assert.equal(failures.length, 1);
    assert.deepEqual(failures[0].details, details);
    await page.locator("#closeProcessLogButton").click();
    assert.equal((await select("n10"))["Level file"], "metadata.csv");
    assert.deepEqual(await geometry(), firstGeometry);

    for (const style of ["standard", "abc"]) {
      await page.locator('[data-domain-policy="viewStyle"]').selectOption(style);
      await page.waitForFunction(style => {
        const collection = JSON.parse(sessionStorage.getItem('ngb.aig-collection.v1'));
        return collection?.records.some(record => record.view?.presentationPolicy?.viewStyle === style);
      }, style);
      const labels = await page.locator('#schematicMount [data-aig-node] text').allTextContents();
      for (const expected of ["n10", "x20", "30", "n40", "70"]) assert.ok(labels.includes(expected), expected);
      const sourceTitle = await page.locator('#schematicMount [data-aig-node]').evaluateAll(nodes =>
        nodes.find(node => node.querySelector('text')?.textContent === '30')?.querySelector('title')?.textContent);
      assert.match(sourceTitle, /node_30/, 'shortened canvas labels expose the complete source name on hover');
      const svg = await download("#exportSvgButton");
      assert.match(svg, />n40<\/text>/);
      assert.match(svg, />n10<\/text>/);
      assert.match(svg, /node_30/);
    }
    const names = ["ci", "newCiLv", ...Array.from({ length: 205 }, (_, i) => `extra${i}`)];
    const values = ["node_30", "2", ...Array.from({ length: 205 }, (_, i) => `value${i}`)];
    await choose("levelInput", file("wide.tsv", `${names.join("\t")}\n${values.join("\t")}`));
    await loaded("ci.blif", "wide.tsv");
    await select("30");
    const toggleFields = page.locator("[data-aig-ci-toggle]");
    assert.equal(await toggleFields.getAttribute("aria-expanded"), "false");
    assert.equal(await fields.isVisible(), false);
    assert.equal(await fields.count(), 0, "folded fields allocate no hidden rows");
    const jump = number => aigPanelCommand(page, "ui page", "inspector", String(number));
    const controls = await aigPanelCommand(page, "ui controls");
    assert.ok(controls.some(item => item.command === "ui page" && item.ref === "inspector" && item.pages === 3));
    assert.ok(controls.some(item => item.command === "ui disclosure" && item.ref === "aigCiFields" && !item.open));
    assert.deepEqual(await jump(4), { code: "PAGE_OUT_OF_RANGE" });
    assert.equal(await toggleFields.getAttribute("aria-expanded"), "false");
    await toggleFields.press("Enter");
    assert.equal(await fields.isVisible(), true);
    assert.equal(await fields.locator("..").getAttribute("aria-rowcount"), "208");
    assert.deepEqual(await aigPanelCommand(page, "ui disclosure", "aigCiFields", "close"), { ref: "aigCiFields", open: false });
    assert.equal(await fields.count(), 0);
    assert.deepEqual(await jump(2), { list: "inspector", page: 2 });
    assert.equal(await toggleFields.getAttribute("aria-expanded"), "true");
    assert.ok(await fields.locator('[data-list-index="100"]').evaluate(row => row.contains(document.activeElement)));
    await page.keyboard.press("ArrowUp");
    assert.ok(await fields.locator('[data-list-index="99"]').evaluate(row => row.contains(document.activeElement)));
    const search = page.locator("#aigCiFields [data-list-filter]");
    await search.fill("extra204");
    assert.equal(await fields.locator("tr").count(), 1);
    assert.equal(await fields.locator("th").getAttribute("data-row-number"), "207");
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      async writeText(value) { window.copiedField = value; }
    } }));
    await fields.locator('[data-aig-ci-field="206"]').click();
    assert.equal(await page.evaluate(() => window.copiedField), "value204");
    await page.evaluate(() => { delete navigator.clipboard; });
    await search.press("Escape");
    assert.deepEqual(await jump(3), { list: "inspector", page: 3 });
    assert.ok(await fields.locator('[data-list-index="200"]').evaluate(row => row.contains(document.activeElement)));
    assert.match(await fields.textContent(), /value204/);
    for (const tab of ["connections", "source", "analysis"]) {
      await page.locator(`[data-aig-inspector-tab="${tab}"]`).click();
    }
    assert.equal(await fields.isVisible(), true);
    assert.ok(await fields.locator('[data-list-index="200"]').count());
    await mkdir(new URL("../../dc_runs/ci_input/", import.meta.url), { recursive: true });
    await page.screenshot({ path: fileURLToPath(new URL("../../dc_runs/ci_input/inspector.png", import.meta.url)) });
    await page.reload();
    await loaded("ci.blif", "wide.tsv");
    assert.equal((await select("30"))["Source CI"], "node_30");
    assert.ok(await fields.locator('[data-list-index="200"]').count(), "restore uses the existing zero-based inspector page");
    await select("clk");
    await select("30");
    assert.equal(await fields.locator("tr").count(), 0);
    assert.equal(await toggleFields.getAttribute("aria-expanded"), "false");
    await choose("addAigInput", file("another.blif", blif));
    await switchGraph("another.blif");
    assert.equal((await select("30"))["Source CI"], undefined);
    await openMenu();
    await page.locator("#pasteLevelButton").click();
    await page.locator("#netlistTextInput").fill("ci newCiLv\tnote\nx20 8\tpasted");
    await page.locator("[data-text-submit]").click();
    await loaded("another.blif", "pasted Level");
    assert.equal((await select("x20"))["Input newCiLv"], "8");
    await switchGraph("ci.blif");
    assert.equal((await select("30"))["Level file"], "wide.tsv");
    await choose("levelInput", file("legacy.level", "node_30 1"));
    await loaded("ci.blif", "legacy.level");
    assert.equal((await select("30"))["Reported AT level"], "1");
    assert.equal(await page.locator('[data-aig-ci-input]').count(), 0);

    // Generic CSV classification must preserve CI schema failures instead of
    // silently treating newCiLv and metadata as Timing AT/RT columns.
    await choose("fileInput", file("wrong_header.csv", "input, newCiLv, score\nx20, 3, 7"));
    const headerFailure = page.locator('#processLogList .level-error').filter({ hasText: "wrong_header.csv" });
    await headerFailure.waitFor({ state: "attached" });
    if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
    await headerFailure.locator("summary").click();
    const headerDetails = JSON.parse(await headerFailure.locator("pre").innerText());
    assert.equal(headerDetails.operation, "aig.level.import");
    assert.equal(headerDetails.error.code, "aig.level-header");
    assert.equal(headerDetails.line, 1);
    assert.equal(headerDetails.retainedPreviousView, true);
    const headerRecords = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse)
      .filter(record => record.level === "error" && record.details?.fileName === "wrong_header.csv");
    assert.equal(headerRecords.length, 1);
    assert.deepEqual(headerRecords[0].details, headerDetails);
    await page.locator("#closeProcessLogButton").click();
    assert.equal((await select("30"))["Reported AT level"], "1");
    assert.equal(await page.evaluate(async () => {
      const { createAigCollectionStorage } = await import('/src/persistence/aig_collection_storage.js');
      const saved = createAigCollectionStorage(() => sessionStorage).load();
      return saved.entries.find(entry => entry.id === saved.activeId).source.levelFile.name;
    }), "legacy.level");

    // Exercise the real picker callback: an old File.text rejection must not
    // overwrite the status or log against a subsequently imported document.
    await page.evaluate(() => {
      const original = File.prototype.text;
      File.prototype.text = function () {
        if (this.name === 'failed_read.blif') return Promise.reject(Object.assign(
          new Error('injected AIG file read failure', { cause: new Error('reader disconnected') }), { code: 'AIG_READ_PROBE' }));
        if (this.name === 'stale_read.blif') return new Promise((resolve, reject) => {
          window.rejectStaleAigRead = () => reject(new Error('stale read failure'));
        });
        return original.call(this);
      };
    });
    await choose("addAigInput", file("failed_read.blif", blif));
    const readFailure = page.locator('#processLogList .level-error').filter({ hasText: "injected AIG file read failure" });
    await readFailure.waitFor({ state: "attached" });
    if (!await page.locator("#processLogList").isVisible()) await page.locator("#toggleProcessLogButton").click();
    await readFailure.locator("summary").click();
    const readDetails = JSON.parse(await readFailure.locator("pre").innerText());
    assert.equal(readDetails.operation, "aig.collection.add");
    assert.equal(readDetails.code, "AIG_READ_PROBE");
    assert.equal(readDetails.fileName, "failed_read.blif");
    assert.ok(readDetails.documentId && readDetails.sessionId && readDetails.requestId);
    assert.equal(readDetails.retainedPreviousView, true);
    assert.equal(readDetails.error.cause.message, "reader disconnected");
    assert.ok(readDetails.error.stack);
    const readRecords = (await download("#exportProcessLogButton")).trim().split(/\r?\n/).map(JSON.parse)
      .filter(record => record.level === "error" && record.details?.code === "AIG_READ_PROBE");
    assert.equal(readRecords.length, 1);
    assert.deepEqual(readRecords[0].details, readDetails);
    await page.locator("#closeProcessLogButton").click();
    const beforeStaleErrors = await page.locator('#processLogList .level-error').count();
    await choose("addAigInput", file("stale_read.blif", blif));
    await page.waitForFunction(() => typeof window.rejectStaleAigRead === 'function');
    await choose("addAigInput", file("replacement_read.blif", blif));
    await switchGraph("replacement_read.blif");
    const replacementStatus = await page.locator('#statusBar').textContent();
    await page.evaluate(async () => {
      window.rejectStaleAigRead();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.equal(await page.locator('#statusBar').textContent(), replacementStatus);
    assert.equal(await page.locator('#processLogList .level-error').count(), beforeStaleErrors);

    // A real v1 archive can select the opposite canonical representative of a
    // symmetric branch. Restoring it must still select the same source object.
    const restoredIds = await page.evaluate(async () => {
      const { importAigSource } = await import('/src/domains/aig/aig_import.js');
      const { encodeDomainWorkspace } = await import('/src/persistence/domain_workspace_storage.js');
      const text = '.model saved\n.inputs a b\n.outputs y\n.names node30 node40 y\n11 1\n.names node20 a node40\n11 1\n.names node10 a node30\n11 1\n.names a b node20\n11 1\n.names a b node10\n11 1\n.end';
      const source = { name: 'symmetric_saved.blif', format: 'blif', text };
      const legacy = importAigSource(text, { ...source, normalizationVersion: 1 }).model;
      const current = importAigSource(text, source).model;
      const find = model => model.nodes.find(node => node.kind === 'and' && node.sourceRefs.some(ref => ref.id === 'node20')).id;
      const oldId = find(legacy), newId = find(current);
      const outputId = legacy.nodes.find(node => node.kind === 'po').id;
      const archive = encodeDomainWorkspace({ domainId: 'aig', source,
        normalizationVersion: 1, selectedId: oldId, presentationPolicy: { viewStyle: 'abc' },
        focus: { viewMode: 'focused', focusedRootNodeIds: [oldId], activeFocusedRootNodeId: oldId, faninDepth: 1, fanoutDepth: 2,
          showPath: { enabled: true, starts: [oldId], ends: [outputId] } } });
      return { oldId, newId, archive };
    });
    assert.notEqual(restoredIds.oldId, restoredIds.newId, 'fixture exercises a changed symmetric identity');
    // Install after the departing page has performed its beforeunload save.
    await page.addInitScript(archive => {
      sessionStorage.removeItem('ngb.aig-collection.v1');
      sessionStorage.setItem('ngb.domain-workspace.v1', archive);
    }, restoredIds.archive);
    await page.reload();
    await loaded('symmetric_saved.blif');
    assert.equal(await page.locator('[data-aig-inspected-id]').getAttribute('data-aig-inspected-id'), restoredIds.newId);
    await page.locator('[data-aig-inspector-tab="source"]').click();
    assert.match(await page.locator('[data-aig-inspector-content="source"]').textContent(), /node20/);
    const saved = await readAigArchive(page);
    assert.equal(saved.normalizationVersion, 3);
    assert.equal(saved.selectedId, restoredIds.newId);
    assert.equal(saved.focus.activeFocusedRootNodeId, restoredIds.newId);
    assert.deepEqual(saved.focus.focusedRootNodeIds, [restoredIds.newId]);
    assert.deepEqual(saved.focus.showPath.starts, [restoredIds.newId]);
    assert.deepEqual(errors, []);
    console.log("CI source matching, source hover titles, metadata-only geometry, both views/SVG, continuous fields and remote disclosure, invalid headers, current/stale file reads, failure details/JSONL, mixed-whitespace paste, replacement, multi-graph restore and v1 identity migration passed.");
  } finally { await page.close(); }
}, { root, chromium, executablePath: process.env.NGB_CHROME });
