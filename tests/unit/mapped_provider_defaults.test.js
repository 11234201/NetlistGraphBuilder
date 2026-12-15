import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildModuleWorkspace } from "../../src/app/moduleWorkspace.js";
import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("the mapped worker measures the Whole view and reports its complete logical input separately", async () => {
  const fixture = path.join(root, "tests/fixtures/multibit/partial_output_via_wire.v");
  const { modules } = parseVerilog(await readFile(fixture, "utf8"));
  for (const connectionMode of ["bus", "bits"]) {
    const { fullGraph, sourceGraph } = await buildModuleWorkspace({
      module: modules[0], moduleLibrary: modules, layoutProvider: getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID),
      viewMode: "whole", presentationPolicy: { connectionMode }
    });
    const result = spawnSync(process.execPath, ["tools/test-one-mapped-case.mjs", fixture, "--hard"], {
      cwd: root, encoding: "utf8", windowsHide: true, timeout: 45000,
      env: { ...process.env, MAPPED_CASE_PROVIDER: DEFAULT_LAYOUT_PROVIDER_ID, MAPPED_CASE_CONNECTION_MODE: connectionMode }
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    const { rawNodes, rawEdges, nodes, edges, routedEdges, violations } = JSON.parse(result.stdout);
    assert.equal(fullGraph.nodes.filter(node => node.kind === "implicit").length, 8);
    assert.equal(sourceGraph.nodes.some(node => node.kind === "implicit"), false);
    assert.deepEqual([rawNodes, rawEdges], [fullGraph.nodes.length, fullGraph.edges.length]);
    assert.deepEqual([nodes, edges], [sourceGraph.nodes.length, sourceGraph.edges.length]);
    assert.deepEqual([routedEdges, violations], [edges, 0]);
  }
});

test("mapped runner and standalone worker follow the product default and preserve explicit overrides", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ngb-mapped-provider-"));
  const fixture = path.join(directory, "tiny_mapped.v");
  try {
    await writeFile(fixture, "module tiny(input a, output y); BUF_X1 u(.A(a), .Z(y)); endmodule\n");
    for (const override of [undefined, "elk-layered"]) {
      const env = { ...process.env, MAPPED_CASE_ROOT: directory, EXPECTED_MAPPED_CASES: "1",
        MAPPED_CASE_NO_COLLAPSE: "1", MAPPED_HARD_INVARIANTS: "1", MAPPED_CASE_TIMEOUT_MS: "45000" };
      delete env.MAPPED_CASE_PROVIDER;
      if (override) env.MAPPED_CASE_PROVIDER = override;
      const expected = override || DEFAULT_LAYOUT_PROVIDER_ID;
      const run = (script, args = []) => {
        const result = spawnSync(process.execPath, [script, ...args], {
          cwd: root, env, encoding: "utf8", timeout: 15000, windowsHide: true
        });
        assert.equal(result.error, undefined, result.error?.message);
        assert.equal(result.status, 0, result.stderr + result.stdout);
        return result.stdout;
      };
      const metrics = JSON.parse(run("tools/test-one-mapped-case.mjs", [fixture, "--no-collapse", "--hard"]));
      assert.equal(metrics.providerId, expected);
      assert.equal(metrics.routedEdges, metrics.edges);
      assert.equal(metrics.violations, 0);
      const batch = run("tools/test-mapped-cases.mjs", ["--hard"]);
      assert.ok(batch.includes(`mapped configuration: provider=${expected}, cases=1, timeoutMs=45000, hardInvariants=true, noCollapse=true`));
      assert.ok(batch.includes("mapped cases=1, failed=0, violations=0/0"));
      assert.ok(batch.includes(`provider=${expected}, noCollapse=true`));
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
