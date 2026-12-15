import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { sanitizeLogDetails } from "../../src/foundation/log_details.js";
import { largeManifestPath, verifyLargeCorpus } from "../../tools/large_corpus_policy.mjs";
import { createLargeCorpusProvider } from "../../tools/large_corpus_provider.mjs";
import { displayed, literal, scenario, until } from "./large_shell_probe.mjs";
import { assertLazy, calls, focused, submit, wait } from "./large_shell_navigation.mjs";

export async function runRealCase(entry, indexPath) {
  return scenario("indexed", entry.name, async context => {
    const { server, page, report, shell, paints, open } = context;
    report.sha256 = entry.sha256;
    report.topModule = entry.topModule;
    report.expandedCells = server.expandedCells;
    const target = server.sampleTarget(entry.hierarchical ? 4 : 0);
    report.occurrenceDepth = target.occurrencePath.length;
    assert.ok(entry.hierarchical ? report.occurrenceDepth >= 4 : report.occurrenceDepth === 0);
    const job = await submit(context, "gui_focus " + literal(JSON.stringify(target)) + " -fanin 3 -fanout 3 -deferred");
    report.cold = job;
    await sleep(2000);
    assert.equal(server.requests().length, 0);
    await open();
    const paint = await focused(context, job, "cell:" + target.canonicalId);
    report.joinToPaintMs = paint.received - report.joinStarted;
    assert.ok(paint.edges > 0 && paint.nodes > 1);
    assert.equal(paint.module, target.moduleName);
    assertLazy(server);
    assert.equal(calls(server, "design.traceSubgraph").length, 1);
    await until(() => shell.controls.find(e => e.event === "job.completed" && e.requestId === job.id), "job SSE");

    const { starts, ends } = server.samplePath(target);
    const endpoint = ref => "[list " + literal(JSON.stringify(ref)) + "]";
    const path = await submit(context, "gui_show_path -from " + endpoint(starts[0]) + " -to " + endpoint(ends[0]));
    await wait(context, path);
    const shown = await until(() => paints.find(p => p.received > path.started && p.path), "indexed path paint");
    report.path = { ...path, paintMs: shown.received - path.started };
    assert.ok(shown.edges > 0 && shown.module === target.moduleName);
    assert.ok(await page.evaluate(ids => ids.every(id => window.largeProbe.graph().nodes.some(n =>
      n.id === "cell:" + id || n.ref?.instance === id)), [starts[0].canonicalId, ends[0].canonicalId]));
    assert.equal(calls(server, "design.traceSubgraph").at(-1).queryKind, "path");
    const search = page.locator("#searchInput");
    const hits = page.locator(".search-result-main");
    const start = performance.now();
    await search.fill(target.canonicalId);
    await until(() => calls(server, "design.searchObjects").length, "indexed global search");
    await hits.first().waitFor({ timeout: 15000 });
    report.searchMs = performance.now() - start;
    if (!entry.hierarchical) {
      // Reopen the real flat gate from search, then page through a broader
      // prefix. The two pages must come from separate requests to the index.
      const before = calls(server, "design.traceSubgraph").length;
      await hits.getByText(target.displayName, { exact: true }).first().click({ timeout: 5000 });
      const reopened = await until(() => paints.find(p => p.sequence > shown.sequence && p.mode === "focused" &&
        p.roots?.includes("cell:" + target.canonicalId)), "indexed search hit paint");
      // The scope, root and depths are unchanged. The completed trace belongs
      // to this revision and should still be in the workspace cache.
      assert.deepEqual([reopened.nodes, reopened.edges], [paint.nodes, paint.edges]);
      assert.equal(calls(server, "design.traceSubgraph").length, before);
      report.reusedTrace = true;
      await search.fill(target.canonicalId.slice(0, 1));
      const popup = page.locator("#searchResults");
      await popup.locator("[data-search-index]").first().waitFor({ timeout: 15000 });
      const labels = async () => popup.locator("[data-search-index]").evaluateAll(rows =>
        rows.map(row => [Number(row.dataset.searchIndex), row.querySelector(".search-result-label").textContent]));
      const firstPage = await labels();
      await popup.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await until(() => calls(server, "design.searchObjects").some(r => r.cursor), "flat search cursor");
      await popup.locator('[data-search-index="30"]').waitFor({ timeout: 15000 });
      const secondPage = await labels();
      report.searchPages = [firstPage.length, secondPage.length];
      const initial = new Map(firstPage);
      assert.ok(firstPage.length && secondPage.length && secondPage.some(([index]) => index >= 30));
      for (const [index, label] of secondPage) if (initial.has(index)) assert.equal(label, initial.get(index));
      assert.equal(new Set(secondPage.map(([index]) => index)).size, secondPage.length);
      await popup.evaluate(el => { el.scrollTop = 0; });
      await popup.locator('[data-search-index="0"]').waitFor();
      assert.equal((await labels())[0][1], firstPage[0][1]);
    }
    await page.keyboard.press("Escape");
    if (entry.hierarchical) {
      // The deep module is absent from the first directory page. Refresh
      // must rebind the current view even when revision 1 is still current.
      const directories = calls(server, "design.getHierarchy").length;
      const traces = calls(server, "design.traceSubgraph").length;
      await page.getByRole("button", { name: "Refresh design", exact: true }).click({ timeout: 5000 });
      await until(() => calls(server, "design.getHierarchy").length > directories, "refreshed directory");
      await displayed(page, 1);
      const refocus = await submit(context, "gui_focus " + literal(JSON.stringify(target)) + " -fanin 3 -fanout 3");
      const refreshed = await focused(context, refocus, "cell:" + target.canonicalId);
      assert.equal(calls(server, "design.traceSubgraph").length, traces + 1);
      assert.deepEqual([refreshed.module, refreshed.nodes, refreshed.edges], [paint.module, paint.nodes, paint.edges]);
      report.refocusAfterRefresh = refocus;
      const top = await submit(context, "gui_open_module " + literal(entry.topModule));
      await wait(context, top);
      await page.locator("#overviewViewButton").click({ timeout: 5000 });
      const overview = await until(() => paints.find(p => p.received > top.started &&
        p.mode === "hierarchy-overview" && p.module === entry.topModule), "top-level hierarchy overview");
      report.overviewNodes = overview.nodes;
      report.overviewEdges = overview.edges;
      assert.ok(overview.nodes > 0 && overview.edges > 0, "Expected connected child modules in the overview");
      assert.ok(calls(server, "design.getModuleGraph").some(row =>
        row.moduleName === entry.topModule && row.includeLeafCells === false));
    }
    assertLazy(server);
    report.heapMiB = await page.evaluate(() => window.largeProbe.peak / 2 ** 20);
    assert.ok(!report.diagnostics.some(row => row.code === "provider.budget-exceeded"));
    assert.ok(report.heapMiB < 300);
    assert.ok(report.joinToPaintMs > 0 && report.joinToPaintMs < 1000, "Pairing to ROI must be below 1000 ms");
    const returns = [job.returnMs, path.returnMs];
    if (entry.hierarchical) returns.push(report.refocusAfterRefresh.returnMs);
    report.submitMaxMs = Math.max(...returns);
    assert.ok(report.submitMaxMs < 30, "Shell return must be below 30 ms");
  }, { createProvider: ({ token }) => createLargeCorpusProvider({ token, indexPath, entry }) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const manifest = largeManifestPath();
    for (const entry of await verifyLargeCorpus(manifest)) {
      try { await runRealCase(entry, join(dirname(manifest), entry.name + ".sqlite")); }
      catch (error) {
        console.error(JSON.stringify(sanitizeLogDetails({ operation: "corpus.browser", name: entry.name, error })));
        process.exitCode = 1;
      }
    }
  } catch (error) {
    console.error(JSON.stringify(sanitizeLogDetails({ operation: "corpus.verify", code: error.code, error })));
    process.exitCode = 1;
  }
}
