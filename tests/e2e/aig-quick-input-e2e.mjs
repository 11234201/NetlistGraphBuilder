import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runBrowserTest } from './browser_test_session.mjs';
import { readAigArchive } from './aig_archive.mjs';
import { checkAigSymmetry } from './aig_symmetry_checks.mjs';

const { chromium } = await import(process.env.NGB_PLAYWRIGHT_MODULE || 'playwright');
const root = fileURLToPath(new URL('../..', import.meta.url));
const blif = await readFile(new URL('../fixtures/aig/shared_cone.blif', import.meta.url), 'utf8');
const dot = await readFile(new URL('../fixtures/aig/shared_cone.dot', import.meta.url), 'utf8');
const file = (name, text) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
await runBrowserTest(async ({ browser, url }) => {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(url);
  await page.locator('#schematicMount svg').waitFor();
  const loaded = async (name) => {
    await page.waitForFunction((name) => document.querySelector('#statusBar').textContent.includes(`Loaded ${name}`), name);
    await page.locator('#schematicMount [data-aig-node]').first().waitFor();
  };
  for (const id of ['fileInput', 'aigFileInput']) {
    assert.ok((await page.locator(`#${id}`).getAttribute('accept')).split(',').includes('.blif'));
  }
  const aag = await readFile(new URL('../fixtures/aig/shared_cone_reference.aag', import.meta.url), 'utf8');
  const original = await page.locator('#statusBar').textContent();
  await page.locator('#fileInput').setInputFiles(file('old.aag', aag));
  await page.locator('#statusBar').filter({ hasText: /AIGER/ }).waitFor();
  await page.evaluate(text => {
    const data = new DataTransfer();
    data.setData('text/plain', text);
    window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, cancelable: true }));
  }, aag);
  await page.locator('#statusBar').filter({ hasText: /Paste failed.*AIGER/ }).waitFor();
  assert.notEqual(original, await page.locator('#statusBar').textContent());
  const log = page.locator('#processLogList .level-error').filter({ hasText: 'AIGER' });
  await page.evaluate(text => {
    const data = new DataTransfer();
    data.items.add(new File([text], 'renamed.txt'));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: data, cancelable: true }));
  }, aag);
  await log.nth(2).waitFor({ state: 'attached' });
  if (!await page.locator('#processLogList').isVisible()) await page.locator('#toggleProcessLogButton').click();
  await log.first().locator('summary').click();
  const details = JSON.parse(await log.first().locator('pre').innerText());
  assert.equal(details.code, 'aig.unsupported-aiger');
  assert.ok(details.error.stack);
  const ready = page.waitForEvent('download');
  await page.locator('#exportProcessLogButton').click();
  const records = (await readFile(await (await ready).path(), 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
  const failures = records.filter(entry => entry.details?.code === details.code);
  assert.equal(failures.length, 3);
  assert.ok(failures.some(row => row.details.fileName === 'renamed.txt'));
  assert.ok(failures.some(entry => JSON.stringify(entry.details) === JSON.stringify(details)));
  assert.equal(records.filter(entry => entry.details?.operation === 'timing.import').length, 0);
  await page.locator('#closeProcessLogButton').click();
  await page.locator('#fileInput').setInputFiles(file('generic.BLIF', blif));
  await loaded('generic.BLIF');
  await page.locator('#aigFileInput').setInputFiles(file('saved_as_text.txt', blif));
  await loaded('saved_as_text.txt');
  await page.locator('#pasteAigButton').evaluate((button) => button.click());
  const padded = '\r\n  ' + dot.replace(/\r?\n/g, '\r\n') + '\r\n';
  await page.locator('#netlistTextInput').fill(padded);
  const submitted = await page.locator('#netlistTextInput').inputValue();
  assert.equal(submitted.replace(/\r\n/g, '\n'), padded.replace(/\r\n/g, '\n'), 'textarea keeps leading and trailing whitespace');
  await page.locator('#netlistTextInput').press('Control+Enter');
  await loaded('pasted AIG');
  assert.equal(await page.locator('#netlistTextDialog').evaluate((dialog) => dialog.open), false);
  const snapshot = async () => (await readAigArchive(page)).source.text;
  assert.equal(await snapshot(), submitted);
  await page.locator('#pasteAigButton').evaluate((button) => button.click());
  await page.locator('#netlistTextInput').fill('\n.model invalid\n  .bad\n.end');
  await page.locator('#netlistTextInput').press('Control+Enter');
  await page.waitForFunction(() => document.querySelector('#statusBar').textContent.includes('Paste failed'));
  assert.match(await page.locator('#statusBar').textContent(), /:3:3/);
  assert.equal(await snapshot(), submitted);
  assert.equal(await page.locator('#netlistTextDialog').evaluate((dialog) => dialog.open), true);
  await page.locator('#cancelNetlistTextButton').click();
  await page.evaluate((text) => {
    const data = new DataTransfer(); data.setData('text/plain', text);
    window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, cancelable: true }));
  }, blif);
  await loaded('pasted AIG');
  assert.equal(await snapshot(), blif);
  await page.evaluate((text) => {
    const data = new DataTransfer(); data.items.add(new File([text], 'dropped.blif'));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: data, cancelable: true }));
  }, blif);
  await loaded('dropped.blif');
  await page.evaluate(() => {
    const read = File.prototype.text;
    File.prototype.text = async function (...args) {
      const text = await read.apply(this, args);
      if (this.name === 'held.blif') {
        await new Promise((resolve) => { window.releaseHeldAig = resolve; });
        window.heldAigReadFinished = true;
      }
      return text;
    };
  });
  await page.locator('#fileInput').setInputFiles(file('held.blif', blif));
  await page.waitForFunction(() => Boolean(window.releaseHeldAig));
  await page.locator('#pasteAigButton').evaluate((button) => button.click());
  await page.locator('#netlistTextInput').fill(dot);
  const newer = await page.locator('#netlistTextInput').inputValue();
  await page.locator('#netlistTextInput').press('Control+Enter');
  await loaded('pasted AIG');
  await page.evaluate(() => window.releaseHeldAig());
  await page.waitForFunction(() => window.heldAigReadFinished);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await snapshot(), newer, 'a stale file read cannot replace the newer pasted AIG');
  if (process.env.NGB_AIG_SAMPLE) {
    const sample = await readFile(process.env.NGB_AIG_SAMPLE, 'utf8');
    await page.locator('#fileInput').setInputFiles(file('user_sample.blif', sample));
    await loaded('user_sample.blif');
    const count = await page.locator('#schematicMount [data-aig-node]').count();
    assert.ok(count > 0);
    await page.locator('#pasteAigButton').evaluate((button) => button.click());
    await page.locator('#netlistTextInput').fill(sample);
    await page.locator('#netlistTextInput').press('Control+Enter');
    await loaded('pasted AIG');
    assert.equal(await page.locator('#schematicMount [data-aig-node]').count(), count);
    console.log(JSON.stringify({ sampleNodes: count, fileAndPaste: 'passed' }));
  }
  assert.deepEqual(errors, []);
  await page.close();
  await checkAigSymmetry(browser, url);
}, { root, chromium, executablePath: process.env.NGB_CHROME });
console.log('AIG quick input: file filters, content detection, paste, drop and failure retention passed');
