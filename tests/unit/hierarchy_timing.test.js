import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { createHierarchyTiming } from "../../tools/hierarchy_timing.mjs";

test("OpenSTA rejects incomplete inputs and a cancelled launch before reading files", async () => {
  const options = { netlist: "chip.v", top: "chip", sdc: "constraints.sdc", liberty: ["cell.lib"] };
  for (const key of ["netlist", "top", "sdc", "liberty"]) {
    await assert.rejects(createHierarchyTiming({ ...options, [key]: undefined }), { code: "hierarchy.invalid-input" });
  }
  await assert.rejects(createHierarchyTiming({ ...options, liberty: [] }), { code: "hierarchy.invalid-input" });
  for (const bad of [{ netlist: 2 }, { liberty: ["private\0file"] }, { sdc: {} }, { sta: [] }])
    await assert.rejects(createHierarchyTiming({ ...options, ...bad }), { code: "hierarchy.invalid-input" });
  await assert.rejects(createHierarchyTiming({ ...options, signal: AbortSignal.abort() }), { code: "CANCELLED" });
});

test("OpenSTA startup failure retains its native cause and redacts private launch paths", async t => {
  const folder = await mkdtemp(join(tmpdir(), "ngb-private-sta-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const netlist = join(folder, "chip.v");
  await writeFile(netlist, "module chip(); endmodule\n");
  // A missing executable must settle even if the concurrent index is still running.
  const options = { netlist, top: "chip", liberty: ["cell.lib"], sdc: "constraints.sdc",
    sta: join(folder, "not-installed"), indexReady: new Promise(() => {}) };
  await assert.rejects(createHierarchyTiming(options), error => {
    assert.equal(error.code, "PROVIDER_UNREACHABLE");
    assert.equal(error.cause.code, "ENOENT");
    assert.match(error.cause.message, /not-installed/);
    const details = sanitizeLogDetails(error);
    assert.equal(details.cause.code, "ENOENT");
    assert.ok(details.stack && details.cause.stack && details.cause.message);
    assert.doesNotMatch(JSON.stringify(details), /ngb-private-sta|not-installed|constraints\.sdc|cell\.lib|chip\.v/);
    return true;
  });
});
