// AC-13. Run NGB_TEST_DENSE_IR=1 npm run test:remote-liberty-ir against a
// matching Node checkout via NGB_SSH_HOST and NGB_REMOTE_ROOT. No prebuilt input.
import assert from "node:assert/strict";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFileIrReader } from "../../src/foundation/file_ir_frames.js";

const cells = 2048, instances = 32768, marker = "private_dense_comment_8276";
const name = i => i === 0 ? "ODD" : i === cells - 1 ? "TAIL" : "G" + i;

// Executed on the server. Keep each generated file in the run's own browse root.
export async function generateDenseInputs(root) {
  const comment = "/* " + marker + " */\n";
  let library = comment + "library(dense){\n", design = comment + "module dense_top(input x,y,output z);\n";
  for (let i = 0; i < cells; i++) {
    library += `cell(${name(i)}){pin(X,Y){direction:input;}pin(R){direction:output;function:"X ${i % 2 ? "^" : "&"} Y";}}\n`;
  }
  for (let i = 0; i < instances; i++) {
    const last = i === instances - 1;
    if (!last) design += `wire w${i}; `;
    design += `${name(i % cells)} gate_${i}(.X(${i ? "w" + (i - 1) : "x"}),.Y(y),.R(${last ? "z" : "w" + i}));\n`;
  }
  await writeFile(join(root, "dense.lib"), library + "}\n");
  await writeFile(join(root, "dense.v"), design + "endmodule\n");
  return {"dense.lib":(await stat(join(root, "dense.lib"))).size, "dense.v":(await stat(join(root, "dense.v"))).size};
}

export async function verifyDenseInputs({context, url, command, report, scratch, ssh}) {
  report.phase = "generate dense inputs on SSH host";
  const sizes = JSON.parse(await ssh("node", "--input-type=module", "-e",
    "import {generateDenseInputs} from './tests/e2e/remote_dense_ir.mjs';" +
    "console.log(JSON.stringify(await generateDenseInputs(process.argv[1])));", scratch));
  const page = await context.newPage(), samples = [], library = [];
  const check = report.dense = {cells, instances, leaked:0, addedDelayMs:0};
  page.on("pageerror", () => report.pageErrors++);
  page.on("request", request => {
    if (request.method() !== "POST" || !request.url().endsWith("/__ngb/workbench")) return;
    const {op, id} = request.postDataJSON();
    if (op === "input-chunk") report.rawRequests++;
    if (op !== "input-ir" && op !== "inputs") return;
    samples.push((async () => {
      const response = await request.response();
      const bytes = await response.body();
      if ([marker, "module dense_top(", "library(dense)"].some(text => bytes.includes(text))) check.leaked++;
      const stats = report.requests[id], {files, frame, pending} = JSON.parse(bytes);
      const {responseBodySize} = await request.sizes();
      assert.ok(response.ok() && responseBodySize > 0);
      stats.responseBodyBytes += responseBodySize;
      stats.calls++;
      if (op === "inputs") stats.sourceBytes = files[0].source.size;
      else if (pending) stats.pending++;
      else {
        stats.frames++;
        stats.frameResponseBytes += responseBodySize;
        stats.decodedFrameBytes += bytes.byteLength;
        stats.complete ||= frame.done;
        if (id === "dense-lib") library.push(frame);
      }
    })().catch(() => { check.unreadable = true; }));
  });
  await page.goto(url);
  await page.locator("#remotePageLabel").waitFor({state:"visible"});
  const id = await page.evaluate(() => JSON.parse(sessionStorage.getItem("ngb.remote.page")).page);
  const tab = {id, page};
  async function load(key, verb, file) {
    report.phase = verb.join(" ");
    const stats = report.requests[key] = {command:report.phase, calls:0, frames:0, pending:0,
      responseBodyBytes:0, frameResponseBytes:0, decodedFrameBytes:0};
    const start = performance.now();
    let result = await command(tab, "--request-id", key, ...verb, scratch + "/" + file);
    stats.firstWaitMs = Math.round(performance.now() - start);
    stats.firstStatus = result.error?.code ?? result.status;
    for (let i = 0; i < 3 && result.error?.code === "WAIT_TIMEOUT"; i++) {
      assert.equal(result.requestId, key);
      assert.equal(result.jobStatus, "executing");
      result = await command(tab, "job", "wait", key);
    }
    stats.endToEndMs = Math.round(performance.now() - start);
    stats.status = result.status;
    assert.deepEqual([result.requestId, result.page, result.status], [key, id, "committed"]);
    await Promise.all(samples);
    assert.ok(!check.unreadable && stats.complete && stats.sourceBytes > 0 && stats.frames > 1);
    assert.equal(stats.sourceBytes, sizes[file]);
    assert.equal(stats.calls, 1 + stats.frames + stats.pending);
  }
  async function query(...args) {
    const result = await command(tab, ...args);
    assert.deepEqual([result.status, result.page], ["committed", id]);
    return result.result;
  }
  await load("dense-lib", ["liberty","load"], "dense.lib");
  report.phase = "dense library contents";
  assert.equal((await query("liberty","status")).cellCount, cells);
  library.sort((a,b) => a.index - b.index);
  const read = createFileIrReader({kind:"liberty", id:library[0].id});
  let model;
  for (const frame of library) model = read(frame);
  assert.equal(Object.keys(model.cells).length, cells);
  assert.equal(model.cells.ODD.pins.R.function, "X & Y");
  check.tailFunction = model.cells.TAIL.pins.R.function;
  assert.equal(check.tailFunction, "X ^ Y");

  await load("dense-design", ["files","import"], "dense.v");
  report.phase = "dense Search-first";
  assert.equal((await query("design","info")).moduleName, "dense_top");
  await page.locator("#schematicMount .search-first-empty").waitFor();
  check.view = (await query("focus","list")).mode;
  assert.equal(check.view, "search-first");
  const last = "gate_" + (instances - 1);
  assert.ok((await query("search","find",last)).some(hit => hit.target.kind === "cell"));
  check.lastInstance = await query("inspect","copy","cell:" + last);
  assert.equal(check.lastInstance, last);
  assert.equal(report.rawRequests, 0);
  assert.equal(check.leaked, 0);
  assert.equal(report.pageErrors, 0);
}
