import assert from "node:assert/strict";

// Independent expected results. Overrides replace only the policy argument in a
// fresh test context. With no override the browser loads unmodified product code.
export const expectedProductPolicy = "B";
export const policies = {
  A: { includeScopedViews: false, nodeLimit: 2000, segmentLimit: 15000 },
  B: { includeScopedViews: true, nodeLimit: 2000, segmentLimit: 15000 },
  C: { includeScopedViews: true, nodeLimit: 1000, segmentLimit: 8000 },
  D: { includeScopedViews: true, nodeLimit: 1500, segmentLimit: 12000 },
  E: { includeScopedViews: true, nodeLimit: 1000, segmentLimit: 15000 },
  F: { includeScopedViews: true, nodeLimit: 2000, segmentLimit: 8000 }
};

export function autoChoices({ viewMode, path, nodeCount, wireSegments }) {
  const ordinary = viewMode === "whole" && !path;
  const scoped = ["whole", "focused", "cross-hierarchy-path", "provider-path"].includes(viewMode);
  return Object.fromEntries(Object.entries(policies).map(([name, policy]) => [name,
    (ordinary || (scoped && policy.includeScopedViews)) &&
      (nodeCount > policy.nodeLimit || wireSegments > policy.segmentLimit) ? "canvas" : "svg"]));
}

export function withTestPolicy(source, key) {
  assert.ok(Object.hasOwn(policies, key), "Unknown renderer policy");
  const marker = "selectAutoRenderBackend(graph, autoPolicy)";
  assert.equal(source.split(marker).length, 2, "Renderer policy injection point changed");
  return source.replace(marker, "selectAutoRenderBackend(graph, " + JSON.stringify(policies[key]) + ")");
}

export async function searchResult(page, label, kind) {
  await page.locator("#searchInput").fill("");
  await page.locator("#searchInput").fill(label);
  return page.locator("#searchResults .search-result")
    .filter({ has: page.locator(".search-result-label", { hasText: new RegExp("^" + label + "$") }) })
    .filter({ has: page.locator(".search-result-kind", { hasText: kind }) }).first();
}

export async function showOutputPath(page) {
  const row = await searchResult(page, "y_out", /^port$/i);
  await row.locator("[data-search-actions]").click();
  await row.locator('[data-search-path="ends"]').click();
  await page.locator("#pathDraft").filter({ hasText: /Ends \(1\)/ }).waitFor();
  await page.locator('#pathPanel [data-path-action="apply"]').click();
  await page.locator("#pathReportDialog").waitFor({ timeout: 90000 });
  const report = await page.locator("#pathReportBody .path-report-summary").innerText();
  assert.match(report, /^complete/i);
  await page.locator('#pathReportDialog [data-path-action="close-report"]').click();
  return report;
}

export async function focusFanout(page, net) {
  await page.locator("#schematicMount .search-first-empty").waitFor();
  if (net) {
    const row = await searchResult(page, net, /^net$/i);
    await row.locator("[data-search-actions]").click();
    await row.locator("[data-search-add-index]").click();
  } else {
    const row = await searchResult(page, "tap_0", /^instance$/i);
    await row.locator("[data-search-index]").click();
  }
  await page.locator("#focusedViewButton.is-active").waitFor();
}
