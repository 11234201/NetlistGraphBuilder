import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeProviderResult } from "../../src/contracts/data_provider.js";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { createHierarchyTiming } from "../../tools/hierarchy_timing.mjs";

// The two lanes have exactly the same slash-joined full name. Distinguish
// the escaped segment from the two-level instance using genuine output delays.
const verilog = String.raw`module lane(input a,b,output y);
 NAND2_X1 \u/logic (.A1(a),.A2(b),.ZN(y));
endmodule
module wrapper(input a,b,output y);
 lane lane(.a(a),.b(b),.y(y));
endmodule
module top(input a,b,output y,z,q);
 lane \u/lane (.a(a),.b(b),.y(y));
 wrapper u(.a(a),.b(b),.y(z));
 lane \unconstrained[0] (.a(a),.b(b),.y(q));
endmodule
`;
const constraints = `create_clock -name vclk -period 2
set_input_delay -max 0.1 -clock vclk [all_inputs]
set_output_delay -max 0.2 -clock vclk [get_ports y]
set_output_delay -max 0.6 -clock vclk [get_ports z]
`;
const near = (value, target) => assert.ok(Math.abs(value - target) < 1e-5, `expected ${target} ns, got ${value} ns`);
const failedAt = (stage, code) => error => error.code === "PROVIDER_UNREACHABLE" &&
  error.cause.stage === stage && error.cause.code === code;

async function exercise(provider) {
  const { dispatch, info } = provider;
  assert.equal(info.clockCount, 1);
  assert.match(info.staRunId, /^opensta-/);
  const a = ["u/lane"], b = ["u", "lane"];
  const query = (occurrencePath, extra, signal) => dispatch({ designId: "lanes", revision: 1,
    rootModuleName: "top", moduleName: "lane", occurrencePath, scope: "occurrence", corner: "typical",
    mode: "setup", ...extra }, signal);
  async function pin(path, expectedRequired) {
    const overlay = normalizeProviderResult("timing.getOverlay", await query(path));
    assert.equal(overlay.staRunId, info.staRunId);
    assert.deepEqual(overlay.occurrencePath, path);
    assert.equal(overlay.records.length, 3);
    const pin = overlay.records.find(row => row.objectRef.terminalId === "ZN");
    assert.deepEqual(pin.objectRef, { kind: "pin", canonicalId: "u/logic", escaped: true,
      displayName: "\\u/logic ", moduleName: "lane", occurrencePath: path, signalSpan: null, terminalId: "ZN" });
    near(pin.required, expectedRequired);
    near(pin.arrival, 0.1081953);
    near(pin.slack, pin.required - pin.arrival);
    return pin.slack;
  }
  const [left, right] = await Promise.all([pin(a, 1.8), pin(b, 1.4)]);
  near(left - right, 0.4);
  near(info.worstSlackNs, right);
  assert.deepEqual((await query(["unconstrained[0]"])).records, []);
  assert.deepEqual((await query([], { rootModuleName: "lane", scope: "module" })).records, []);
  await assert.rejects(query(["u*"]), { code: "OBJECT_NOT_FOUND" });
  await assert.rejects(query(["u/lane\nexit"]), { code: "OBJECT_NOT_FOUND" });
  await assert.rejects(query(a, { moduleName: "wrapper" }), { code: "OBJECT_NOT_FOUND" });
  await assert.rejects(query(a, { mode: "hold" }), { code: "OBJECT_NOT_FOUND" });
  await assert.rejects(query(a, { revision: 2 }), { code: "STALE_REVISION" });
  const active = new AbortController(), queued = new AbortController();
  const stopped = [active, queued].map(c => assert.rejects(query(a, {}, c.signal), { code: "CANCELLED" }));
  const next = pin(b, 1.4);
  active.abort();
  queued.abort();
  await Promise.all(stopped);
  near(await next, right);
  near(await pin(a, 1.8), left);
  return { version: info.version, staRunId: info.staRunId, leftSlackNs: left, rightSlackNs: right };
}

export async function runHierarchyTiming({ sta = process.env.NGB_LARGE_STA,
  liberty = process.env.NGB_LARGE_LIBERTY } = {}) {
  assert.ok(sta && liberty, "Set NGB_LARGE_STA and NGB_LARGE_LIBERTY for real OpenSTA");
  const directory = await mkdtemp(join(tmpdir(), "ngb sta "));
  const netlist = join(directory, "lanes.v"), sdc = join(directory, "io.sdc");
  const options = { netlist, top: "top", sdc, liberty, sta };
  try {
    await writeFile(netlist, verilog);
    await writeFile(sdc, constraints);
    const logs = [];
    const provider = await createHierarchyTiming({ ...options, log: { write(...args) {
      logs.push(args);
      throw new Error("unavailable diagnostic sink");
    } } });
    let result;
    try { result = await exercise(provider); }
    finally { await provider.close(); }
    assert.equal(logs.length, 1);
    assert.equal(logs[0][1], "hierarchy.sta-ready");
    assert.equal(logs[0][3].staRunId, result.staRunId);
    const stop = new AbortController();
    const pending = createHierarchyTiming({ ...options, signal: stop.signal });
    stop.abort();
    await assert.rejects(pending, { code: "CANCELLED" });
    await assert.rejects(createHierarchyTiming({ ...options, indexReady: Promise.resolve({ sha256: "wrong" }) }),
      { code: "hierarchy.sta-mismatch" });
    await writeFile(sdc, "# no clocks\n");
    await assert.rejects(createHierarchyTiming(options), failedAt("sdc", "no-clocks"));
    await writeFile(sdc, "create_clock -name vclk -period 2\n");
    await assert.rejects(createHierarchyTiming(options), failedAt("setup", "no-paths"));
    await writeFile(sdc, "create_clock -name vclk -period 2\nprivate_user_command\n");
    await assert.rejects(createHierarchyTiming(options), error => {
      const details = sanitizeLogDetails(error);
      assert.equal(details.cause.stage, "sdc");
      assert.equal(details.cause.line, 2);
      assert.doesNotMatch(JSON.stringify(details), /private_user_command|io\.sdc|lanes\.v/);
      return true;
    });
    await writeFile(sdc, constraints);
    await writeFile(netlist, verilog.replace("NAND2_X1", "UNKNOWN_CELL"));
    await assert.rejects(createHierarchyTiming(options), failedAt("link", "unresolved-design"));
    return result;
  } finally { await rm(directory, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify(await runHierarchyTiming())); }
  catch (error) {
    console.error(JSON.stringify(sanitizeLogDetails({ operation: "hierarchy.timing.e2e",
      code: error.code || "hierarchy.timing.failed", error })));
    process.exitCode = 1;
  }
}
