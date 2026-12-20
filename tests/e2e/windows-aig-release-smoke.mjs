// Windows-only package smoke. Uses installed Chrome's CDP and Node built-ins;
// no package installation, browser download or network dependency is required.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createServer } from "node:net";
import { waitForBrowserTestServer } from "./browser_test_session.mjs";
import { sharedConeDot, sharedConeDrawing } from "../helpers/aig_fixture_topology.js";

assert.equal(process.platform, "win32", "This smoke test verifies the Windows package");
const root = resolve(import.meta.dirname, "../..");
const version = JSON.parse(await readFile(join(root, "package.json"), "utf8")).version;
const packageRoot = resolve(process.env.NGB_WINDOWS_PACKAGE || join(root, `dist/NetlistGraphBuilder-v${version}-win-x64`));
const output = resolve(process.env.NGB_WINDOWS_AIG_ARTIFACT_DIR || join(root, "dc_runs/aig_windows_release"));
assert.equal((await readFile(join(packageRoot, "VERSION"), "utf8")).trim(), version);
const guides = ["README.md", "USER_GUIDE.md", "CHANGELOG.md", "docs/USER_GUIDE.md", "docs/LINUX_SINGLE_FILE_LAUNCHER.md"];
execFileSync(process.execPath, [join(root, "tools/check_docs_links.mjs"), ...guides.map((guide) => join(packageRoot, guide))], { stdio: "inherit" });
const profile = join(output, "chrome_profile");
await mkdir(output, { recursive: true });
const port = await new Promise((done) => {
  const probe = createServer(); probe.listen(0, "127.0.0.1", () => { const value = probe.address().port; probe.close(() => done(value)); });
});
const server = spawn(join(packageRoot, "NetlistGraphBuilder.exe"), ["--no-browser", "--port", String(port)],
  { cwd: packageRoot, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
let browser, socket, sessionId, sequence = 0;
const pending = new Map();
const errors = [], externalRequests = [];
let browserStderr = "";
let url;
const send = (method, params = {}, session = sessionId) => new Promise((resolveCall, reject) => {
  const id = ++sequence;
  const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timed out: ${method}`)); }, 30000);
  pending.set(id, { resolve: (value) => { clearTimeout(timeout); resolveCall(value); }, reject: (error) => { clearTimeout(timeout); reject(error); } });
  socket.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
});
const evaluate = async (expression) => {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
};
async function waitFor(expression) {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    if (await evaluate(expression)) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`Timed out: ${expression}; status=${await evaluate('document.querySelector("#statusBar")?.textContent')}`);
}
async function openFile(selector, file) {
  const { root: dom } = await send("DOM.getDocument");
  const { nodeId } = await send("DOM.querySelector", { nodeId: dom.nodeId, selector });
  await send("DOM.setFileInputFiles", { nodeId, files: [resolve(root, file)] });
}
async function aigGeometry() {
  return evaluate(`([...document.querySelectorAll('#schematicMount [data-aig-object]')].map(element => ({
    id: element.dataset.aigObject,
    shapes: [...element.querySelectorAll('.aig-node-shape,.aig-edge-path,.aig-edge-arrow')].map(shape => ({
      tag: shape.tagName, attributes: ['d','cx','cy','rx','ry','x','y','width','height','points'].map(key => [key,shape.getAttribute(key)])
    })),
    labels: [...element.querySelectorAll('.aig-node-label')].map(label => ({text:label.textContent,x:label.getAttribute('x'),y:label.getAttribute('y')}))
  })))`);
}
async function aigTopology() {
  return evaluate(`({
    nodes: [...document.querySelectorAll('#schematicMount [data-aig-node]')].map(node => ({
      id:node.dataset.aigNode,kind:node.dataset.aigKind,title:node.getAttribute('aria-label')
    })).sort((a,b)=>a.id.localeCompare(b.id)),
    edges: [...document.querySelectorAll('#schematicMount [data-aig-edge]')].map(edge => ({
      id:edge.dataset.aigEdge,endpoints:edge.getAttribute('aria-label'),
      polarity:[...edge.querySelectorAll('.aig-edge-path')].map(path=>path.hasAttribute('stroke-dasharray'))
    })).sort((a,b)=>a.id.localeCompare(b.id))
  })`);
}
async function selectAigAnalysis(kind, label) {
  const selector = `#schematicMount [data-aig-kind="${kind}"]`;
  await evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(node =>
    node.querySelector(".aig-node-label").textContent === ${JSON.stringify(label)}).dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
    document.querySelector('[data-aig-inspector-tab="analysis"]').click()`);
  return evaluate(`Object.fromEntries([...document.querySelectorAll('[data-aig-inspector-content="analysis"] dt')].map(item=>[item.textContent,item.nextElementSibling.textContent]))`);
}
async function pathReportDetail() {
  return evaluate(`(() => {
    const detail = document.querySelector("#pathReportDialog .path-report-detail");
    return { name: detail.querySelector(".path-detail-name").textContent,
      metrics: Object.fromEntries([...detail.querySelectorAll(".path-metrics > div")].map((item) =>
        [item.querySelector("dt").textContent, item.querySelector("dd").textContent])),
      visibility: detail.querySelector(".path-detail-meta").textContent,
      canLocate: Boolean(detail.querySelector('[data-path-action="locate"]')) };
  })()`);
}
async function exerciseViewport(aig) {
  await evaluate('document.getElementById("fitButton").click()');
  const point = await evaluate(`(() => {
    const mount = document.getElementById("schematicMount"), box = mount.getBoundingClientRect();
    for (const x of [5, 20, 80, box.width / 2]) for (const y of [5, 20, 80, box.height / 2]) {
      const point = { x: box.x + x, y: box.y + y }, hit = document.elementFromPoint(point.x, point.y);
      if (mount.contains(hit) && !hit.closest("[data-node-id],[data-edge-id],[data-domain-object]")) return point;
    }
    return null;
  })()`);
  assert.ok(point, "The visible schematic must offer a blank pan origin");
  const transform = () => evaluate('document.querySelector(".schematic-content").getAttribute("transform")');
  const before = await transform();
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x + 35, y: point.y + 20, buttons: 1 });
  await waitFor('document.getElementById("canvas").classList.contains("is-panning")');
  if (aig) assert.ok(await evaluate('[...document.querySelectorAll(".aig-node-label")].some(e=>getComputedStyle(e).display==="none")'));
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x + 35, y: point.y + 20, button: "left", buttons: 0, clickCount: 1 });
  await waitFor('!document.getElementById("canvas").classList.contains("is-panning")');
  assert.notEqual(await transform(), before);
  if (aig) assert.ok(await evaluate('[...document.querySelectorAll(".aig-node-label")].every(e=>getComputedStyle(e).display!=="none" && getComputedStyle(e).visibility==="visible")'));
  const panned = await transform();
  await send("Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX: 0, deltaY: -40 });
  await waitFor(`document.querySelector(".schematic-content").getAttribute("transform") !== ${JSON.stringify(panned)}`);
  await waitFor('!document.getElementById("canvas").classList.contains("is-view-interacting")');
  if (aig) assert.ok(await evaluate('[...document.querySelectorAll(".aig-node-label")].every(e=>getComputedStyle(e).display!=="none" && getComputedStyle(e).visibility==="visible")'));
  else {
    const node = await evaluate('(()=>{const n=document.querySelector(".node[data-kind=cell]"),b=n.querySelector(".node-shape").getBoundingClientRect();return {id:n.dataset.nodeId,x:b.x+b.width/2,y:b.y+b.height/2}})()');
    for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: node.x, y: node.y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 });
    await waitFor(`document.querySelector('.node.is-selected')?.dataset.nodeId === ${JSON.stringify(node.id)}`);
    assert.equal(await evaluate('getComputedStyle(document.querySelector(".node.is-selected .node-selection-outline")).visibility'), "visible");
    assert.equal(await evaluate('getComputedStyle(document.querySelector(".node.is-selected .node-selection-outline")).pointerEvents'), "stroke");
  }
}
try {
  url = await waitForBrowserTestServer(server);
  browser = spawn(process.env.NGB_CHROMIUM_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe",
    ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  const endpoint = await new Promise((resolveEndpoint, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome startup timed out: ${browserStderr}`)), 15000);
    browser.on("error", (error) => { clearTimeout(timer); reject(error); });
    browser.stderr.on("data", (chunk) => {
      browserStderr += chunk;
      const match = browserStderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); resolveEndpoint(match[1]); }
    });
  });
  socket = new WebSocket(endpoint);
  await new Promise((connected, reject) => { socket.addEventListener("open", connected, { once: true }); socket.addEventListener("error", reject, { once: true }); });
  socket.addEventListener("message", ({ data }) => {
    const event = JSON.parse(data);
    if (event.id) {
      const call = pending.get(event.id); pending.delete(event.id);
      if (event.error) call?.reject(new Error(JSON.stringify(event.error))); else call?.resolve(event.result);
    } else if (event.method === "Runtime.exceptionThrown") errors.push(event.params.exceptionDetails);
    else if (event.method === "Network.requestWillBeSent") {
      const requestUrl = event.params.request.url;
      if (/^https?:/.test(requestUrl) && new URL(requestUrl).origin !== new URL(url).origin) externalRequests.push(requestUrl);
    }
  });
  const target = await send("Target.createTarget", { url: "about:blank" }, null);
  ({ sessionId } = await send("Target.attachToTarget", { targetId: target.targetId, flatten: true }, null));
  await send("Runtime.enable"); await send("Network.enable"); await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url });
  await waitFor('document.querySelector("#schematicMount [data-node-id]") && document.querySelector("#statusBar").textContent.includes("Loaded")');
  const snapshots = [];
  for (const [extension, format] of [["blif", "BLIF"], ["dot", "DOT"]]) {
    await openFile("#aigFileInput", `tests/fixtures/aig/shared_cone.${extension}`);
    await waitFor(`document.querySelector("#statusBar").textContent.includes("Loaded shared_cone.${extension}")`);
    const geometry = await aigGeometry(), topology = await aigTopology();
    snapshots.push(topology);
    assert.equal(await evaluate('document.querySelectorAll("[data-aig-node]").length'), 15, format);
    assert.equal(await evaluate('document.querySelectorAll("[data-aig-edge]").length'), 19, format);
    const gates = await evaluate(`[...document.querySelectorAll('#schematicMount [data-aig-kind="and"]')].map(node=>({id:node.dataset.aigNode,label:node.querySelector('.aig-node-label').textContent}))`);
    if (extension === "blif") assert.deepEqual(gates.map(node => node.label).sort(), ["8", "9", "10", "11", "12", "y", "shared", "masked"].sort(),
      "BLIF uses original source numbers and complete nonnumbered names");
    else assert.ok(gates.every(node => node.label === node.id.slice(1)), "ABC DOT retains its canonical numeric gate labels");
    await evaluate('window.__windowsAigSmokePreviousSvg = document.querySelector("#schematicMount svg")');
    await openFile("#aigFileInput", `tests/fixtures/aig/shared_cone.${extension}`);
    await waitFor(`document.querySelector("#statusBar").textContent.includes("Loaded shared_cone.${extension}") && document.querySelector("#schematicMount svg") !== window.__windowsAigSmokePreviousSvg`);
    assert.deepEqual(await aigGeometry(), geometry, `Repeated ${format} imports preserve measured geometry and labels`);
    assert.deepEqual(await aigTopology(), topology);
    await evaluate('delete window.__windowsAigSmokePreviousSvg');
  }
  assert.deepEqual(sharedConeDrawing(snapshots[0]), sharedConeDrawing(snapshots[1], sharedConeDot),
    "BLIF and DOT preserve source connectivity, sharing, input multiplicity and polarity");
  assert.equal(await evaluate('document.querySelector("[data-domain-policy=viewStyle]").value'), "abc");
  assert.equal(await evaluate('document.querySelector("#aigConnectionHighlight").value'), "all");
  await evaluate(`document.querySelector('[data-aig-node][aria-label^="and:"]').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true}));
    const search = document.getElementById('searchInput'); search.value = 'shared'; search.dispatchEvent(new Event('input', {bubbles:true}));
    const style = document.querySelector('[data-domain-policy=viewStyle]'); style.focus(); style.value = 'standard'; style.dispatchEvent(new Event('change', {bubbles:true}));`);
  await waitFor('document.querySelector("#statusBar").textContent === "AIG view: Standard"');
  assert.equal(await evaluate('document.getElementById("searchInput").value'), "shared");
  assert.equal(await evaluate('document.activeElement.dataset.domainPolicy'), "viewStyle");
  assert.ok(await evaluate('document.querySelectorAll("[data-neighbor-role=input]").length') > 0);
  assert.ok(await evaluate('document.querySelectorAll("[data-neighbor-role=output]").length') > 0);
  assert.equal(await evaluate('document.querySelector("[data-aig-node] text").getAttribute("font-family")'), "Arial");
  await exerciseViewport(true);
  for (const id of ['fileInput', 'aigFileInput']) {
    assert.ok((await evaluate(`document.getElementById('${id}').accept`)).split(',').includes('.blif'));
  }
  await openFile('#fileInput', 'tests/fixtures/aig/shared_cone.blif');
  await waitFor('document.querySelector("#statusBar").textContent.includes("Loaded shared_cone.blif")');
  const pasteSource = await readFile(process.env.NGB_AIG_SAMPLE || join(root, 'tests/fixtures/aig/shared_cone.blif'), 'utf8');
  await evaluate(`document.getElementById('pasteAigButton').click();
    document.getElementById('netlistTextInput').value = ${JSON.stringify(pasteSource)};
    document.getElementById('netlistTextForm').requestSubmit()`);
  await waitFor('document.querySelector("#statusBar").textContent.includes("Loaded pasted AIG") && !document.getElementById("netlistTextDialog").open');
  assert.ok(await evaluate('document.querySelectorAll("[data-aig-node]").length') > 0);
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(join(output, "windows-package-aig.png"), Buffer.from(data, "base64"));
  await evaluate('document.getElementById("aigSearchFirstInput").checked = false');
  await openFile("#aigFileInput", join(packageRoot, "examples/aig_ci_inputs.blif"));
  await waitFor('document.getElementById("statusBar").textContent.includes("Loaded aig_ci_inputs.blif") && document.querySelector("#schematicMount [data-aig-node]")');
  await openFile("#levelInput", join(packageRoot, "examples/aig_ci_inputs.csv"));
  await waitFor('document.getElementById("statusBar").textContent.includes("Loaded aig_ci_inputs.blif") && document.getElementById("statusBar").textContent.includes("aig_ci_inputs.csv")');
  const ciInputReport = { input: await selectAigAnalysis("pi", "n10") };
  assert.equal(ciInputReport.input["Source CI"], "n10");
  assert.equal(ciInputReport.input["Input newCiLv"], "5");
  assert.equal(ciInputReport.input["Topology level"], "5");
  assert.equal(ciInputReport.input["Level file"], "aig_ci_inputs.csv");
  assert.equal(ciInputReport.input["Reported AT level"], undefined);
  assert.ok(await evaluate(`[...document.querySelectorAll('[data-aig-ci-input] .aig-ci-value')].some(cell=>cell.textContent==='1.20')`));
  ciInputReport.output = await selectAigAnalysis("po", "70");
  assert.equal(ciInputReport.output["Topology level"], "7");
  assert.equal(await evaluate('document.querySelectorAll("[data-aig-ci-input]").length'), 0);
  ciInputReport.renamedInput = await selectAigAnalysis("pi", "30");
  assert.equal(ciInputReport.renamedInput["Source CI"], "node_30");
  assert.equal(ciInputReport.renamedInput["Input newCiLv"], "2");
  await evaluate('document.querySelector("[data-aig-inspector-tab=source]").click()');
  assert.ok(await evaluate(`[...document.querySelectorAll('.aig-source-list code')].some(item=>item.textContent==='node_30')`),
    "The packaged CI whose display label is 30 retains its complete original name");
  await evaluate('document.getElementById("aigSearchFirstInput").checked = true');
  await openFile("#aigFileInput", join(packageRoot, "examples/aig_mapped_names.blif"));
  await waitFor('document.getElementById("statusBar").textContent.includes("Loaded aig_mapped_names.blif")');
  await waitFor('document.querySelector("#schematicMount .search-first-empty")');
  await evaluate('document.getElementById("wholeViewButton").click()');
  await waitFor('document.querySelector("#schematicMount [data-aig-node]")');
  assert.deepEqual(await evaluate('[...document.querySelectorAll(\'#schematicMount [aria-label^="po:"] .aig-node-label\')].map(n => n.textContent).sort()'), ["n3", "n4"]);
  // Continuous lists mount rows only when the Navigator has a visible viewport.
  await evaluate('if (document.getElementById("navigatorPanel").hidden) document.getElementById("toggleNavigatorButton").click()');
  await waitFor('document.querySelector("[data-aig-nav-tab=analysis]")?.getBoundingClientRect().width > 0');
  await evaluate('document.querySelector("[data-aig-nav-tab=analysis]").click()');
  await waitFor('document.querySelector("[data-aig-analysis-status=complete]") && document.querySelector("[data-aig-analysis-select]")');
  await evaluate('{ const search = document.getElementById("searchInput"); search.value = "input_a"; search.dispatchEvent(new Event("input",{bubbles:true})); }');
  await waitFor('document.querySelector("#searchResults .search-result-main")?.textContent.includes("input_a")');
  await evaluate('document.querySelector("#searchResults .search-result-main").click(); document.getElementById("focusedViewButton").click()');
  await waitFor('!document.getElementById("focusedToolbar").hidden && document.getElementById("cancelDomainImportButton").hidden');
  await evaluate('document.getElementById("faninDepthInput").value = "0"; const field = document.getElementById("fanoutDepthInput"); field.value = "0"; field.dispatchEvent(new Event("change",{bubbles:true}))');
  await waitFor('JSON.parse(sessionStorage.getItem("ngb.aig-collection.v1")).records[0].view.focus.fanoutDepth === 0');
  await evaluate('document.querySelector("[data-aig-nav-tab=analysis]").click()');
  await waitFor('document.querySelector("[data-aig-analysis-status=complete]") && document.querySelector("[data-aig-analysis-category=reconvergence]")?.textContent === "Reconvergence (0)"');
  assert.ok(await evaluate('[...document.querySelectorAll("[data-aig-node]")].some(n => n.dataset.aigNode.startsWith("cut:"))'));
  await evaluate('document.getElementById("showPathButton").click()');
  for (const [term, kind, role] of [["input_a", "pi", "starts"], ["n4", "po", "ends"]]) {
    await evaluate(`{const field=document.getElementById("pathFind");field.value=${JSON.stringify(term)};field.dispatchEvent(new Event("input",{bubbles:true}));}`);
    await evaluate(`[...document.querySelectorAll("#pathCandidates .path-row")].find(el=>el.textContent.includes("· ${kind}")).querySelector('[data-path-action="${role}"]').click()`);
  }
  await evaluate('document.querySelector("#pathPanel [data-path-action=apply]").click()');
  await waitFor('document.querySelector("#pathPanel[data-enabled]") && document.getElementById("pathReportDialog").open && document.querySelector("#pathReportDialog .path-report-detail .path-metrics")');
  await evaluate('document.querySelector("#pathReportDialog .path-report-row[data-path-section=starts]").click()');
  const startDetail = await pathReportDetail();
  assert.match(startDetail.name, /input_a/);
  assert.deepEqual(startDetail.metrics, { "To selected end": "2 levels", "From start": "0 levels" });
  assert.ok(startDetail.canLocate, "The visible start remains locatable from its selected detail");
  await send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
  await evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
  const pathReportLayout = await evaluate(`(() => {
    const dialog = document.getElementById("pathReportDialog"), box = dialog.getBoundingClientRect();
    const controls = [...dialog.querySelectorAll(".path-tabs button, [data-path-filter], [data-path-sort], .path-report-detail button, .path-report-footer button, [data-path-action=close-report]")];
    const clippedControls = controls.filter((control) => {
      const bounds = control.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return true;
      for (let parent = control.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent), parentBox = parent.getBoundingClientRect();
        if (["auto", "scroll", "hidden", "clip"].includes(style.overflowY) &&
          (bounds.top < parentBox.top - 1 || bounds.bottom > parentBox.bottom + 1)) return true;
      }
      return bounds.left < box.left || bounds.right > box.right;
    }).map((control) => control.dataset.pathAction || control.tagName);
    const scrollers = [dialog, ...dialog.querySelectorAll("*")].filter((node) =>
      ["auto", "scroll"].includes(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1)
      .map((node) => node.className || node.id);
    return { bodyChild: dialog.parentElement === document.body, width: box.width,
      withinViewport: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight,
      horizontalOverflow: dialog.scrollWidth > dialog.clientWidth + 1,
      listOverflow: getComputedStyle(dialog.querySelector(".path-report-list")).overflowY,
      rowHeight: dialog.querySelector(".path-report-row").getBoundingClientRect().height,
      extraSteps: dialog.querySelectorAll('[data-path-action="expand-report"], [data-path-action="prev"], [data-path-action="next"]').length,
      clippedControls, scrollers };
  })()`);
  assert.ok(pathReportLayout.bodyChild && pathReportLayout.width >= 1000 && pathReportLayout.withinViewport,
    `Path information opens as an independent wide dialog: ${JSON.stringify(pathReportLayout)}`);
  assert.equal(pathReportLayout.horizontalOverflow, false);
  assert.equal(pathReportLayout.listOverflow, "auto");
  assert.equal(pathReportLayout.rowHeight, 36);
  assert.equal(pathReportLayout.extraSteps, 0);
  assert.deepEqual(pathReportLayout.clippedControls, []);
  assert.ok(pathReportLayout.scrollers.every((name) => name === "path-report-list"));
  const pathScreenshot = await send("Page.captureScreenshot", { format: "png" });
  await writeFile(join(output, "windows-package-path-report.png"), Buffer.from(pathScreenshot.data, "base64"));
  await evaluate('document.querySelector("#pathReportDialog [data-path-action=tab-ends]").click(); document.querySelector("#pathReportDialog .path-report-row[data-path-section=ends]").click()');
  const endDetail = await pathReportDetail();
  assert.match(endDetail.name, /n4|parity/);
  assert.deepEqual(endDetail.metrics, { "To selected end": "0 levels", "From start": "2 levels" });
  assert.match(endDetail.visibility, /outside Focused/);
  assert.equal(endDetail.canLocate, false, "An endpoint outside Focused is reported without a Locate action");
  await evaluate('document.querySelector("#pathReportDialog [data-path-action=close-report]").click()');
  await waitFor('!document.getElementById("pathReportDialog").open');
  assert.ok(await evaluate('Boolean(document.querySelector("#pathPanel[data-enabled]"))'), "Closing the report retains the applied query");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await openFile("#fileInput", "examples/two_equivalent_style_modules.v");
  await waitFor('document.querySelector("#domainToolbar").hidden && document.querySelector("#schematicMount [data-node-id]")');
  await exerciseViewport(false);
  await openFile("#fileInput", "tests/fixtures/concatenated_registers.v");
  await waitFor('document.getElementById("statusBar").textContent.includes("Loaded concatenated_registers.v")');
  // The pin roles identify a DFF across cell prefixes, but the name alone cannot prove polarity.
  const registers = await evaluate(`[...document.querySelectorAll('#schematicMount [data-operator-family="DFF"]')].map(node => ({
    instance: node.dataset.label, status: node.dataset.operatorStatus, label: node.getAttribute("aria-label"),
    caption: node.querySelector(".gate-kind")?.textContent,
    pins: [...node.querySelectorAll(".pin-label")].map(pin => pin.textContent).sort()
  }))`);
  assert.deepEqual(registers.map(node => node.instance).sort(), [0, 1, 2, 3].map(bit => `\\capture[${bit}]`));
  for (const register of registers) {
    assert.equal(register.caption, "DFF", register.instance);
    assert.equal(register.status, "unknown", register.instance);
    assert.match(register.label, /unverified.*ALPHA_ADFFR_PN_CELL.*clock \?/, register.instance);
    assert.deepEqual(register.pins, ["CLK", "D", "Q", "RST"], register.instance);
  }
  await evaluate('document.querySelector("[data-nav-tab=analysis]").click()');
  await waitFor('document.querySelector("#netlistAnalysis [data-recon-status=complete], #netlistAnalysis [data-recon-status=partial]")');
  await openFile("#fileInput", "tests/fixtures/multibit/01_vector_mux.v");
  await waitFor(`document.querySelector('#schematicMount [data-node-id="cell:u5"][data-operator-family="MUX"][data-operator-status="verified"]') &&
    document.querySelector('#schematicMount .edge[data-bus-width="2"]')`);
  assert.deepEqual(errors, []);
  assert.deepEqual(externalRequests, []);
  const report = { packageRoot, checks: ["Package version and offline guide links", "Windows executable startup", "Netlist startup", "BLIF real WASM", "BLIF/DOT topology identity and format-specific labels", "Repeated per-format imports preserve geometry", "Standard/Logic View switch and default neighbor highlighting", "Style switch retains search and keyboard focus", "AIG and Netlist real pointer pan and wheel", "AIG gesture labels restore", "BLIF file filters and generic picker", "AIG paste real WASM", "Packaged CI CSV newCiLv propagation, metadata and original source names", "Indexed AIG import, explicit Whole and short BLIF port labels", "Packaged mapped OR/XOR and design-name search", "Focused cut removes Whole reconvergence", "Selected-end detail distances outside the Focused canvas", "Independent wide Path information dialog and accessible actions", "Closing the report preserves the applied query", "Netlist restoration", "Generic register caption and Netlist reconvergence Worker", "No external requests or page errors"], ciInputReport, pathReportLayout, errors, externalRequests };
  report.checks.push("Packaged vector MUX and bus edges");
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (socket?.readyState === WebSocket.OPEN) {
    try { await send("Browser.close", {}, null); } catch { /* process cleanup below */ }
    socket.close();
  }
  for (const process of [browser, server]) if (process && process.exitCode === null) {
    const exited = new Promise((done) => process.once("exit", done));
    process.kill();
    await Promise.race([exited, new Promise((done) => setTimeout(done, 3000))]);
  }
  assert.ok(profile.startsWith(output + "/") || profile.startsWith(output + "\\"));
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
