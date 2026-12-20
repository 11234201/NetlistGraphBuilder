import assert from "node:assert/strict";
import { assertAigPhase, mappedDriverId } from "./aig_phase_checks.mjs";

async function assertCommandFailure(page, run, failure, scope, operation, code, message) {
  assert.equal(failure.status, "failed");
  assert.equal(failure.error.code, code);
  const log = (await run("log", "list", "--level", "error")).filter(row => row.details?.requestId === failure.requestId);
  assert.equal(log.length, 1);
  const [entry] = log;
  assert.equal(entry.details.documentId, scope.documentId);
  assert.equal(entry.details.graphId, scope.graphId);
  assert.equal(entry.details.operation, operation);
  assert.equal(entry.details.code, code);
  assert.match(entry.details.error.stack, message);
  await run("log", "detail", String(entry.sequence));
  assert.match(await page.locator(`[data-log-sequence="${entry.sequence}"] details`).innerText(), message);
  assert.deepEqual((await run("log", "copy")).text.split("\n").filter(Boolean).map(JSON.parse)
    .find(row => row.sequence === entry.sequence).details, entry.details);
  await page.locator("#closeProcessLogButton").click();
}

async function assertSelection(page, hit, selection) {
  const [binding] = hit.bindings;
  assert.equal(selection.documentId, hit.documentId);
  assert.equal(selection.sourceRevision, hit.sourceRevision);
  assert.equal(selection.graphId, hit.graphId);
  assert.equal(selection.id, hit.id);
  assert.deepEqual(selection.binding, binding);
  const saved = await assertAigPhase(page, binding.signalId, binding.usage);
  assert.equal(saved.graphId, hit.graphId);
  assert.equal(saved.selectedId, hit.id);
  assert.deepEqual(saved.mapping, binding);
}

async function verifyPairedPhases({ page, project, command, run }) {
  const find = async (name, id) => {
    const hits = (await run("search", "find", name, "--compact")).entries.filter(hit => hit.id === id);
    assert.equal(hits.length, 1);
    return hits[0];
  };
  const positive = await find("demo/neither", mappedDriverId);
  for (const [id, signal, name, inverted, usage] of [
    [mappedDriverId, "n3", "demo/neither", false, "driver"],
    [mappedDriverId, "n2", "demo/either", true, "driver"],
    ["po0", "n3", "demo/neither", false, "output"]
  ]) {
    const hit = id === mappedDriverId && !inverted ? positive : await find(name, id);
    const [binding] = hit.bindings;
    assert.deepEqual([binding.nodeId, binding.signalId, binding.name, binding.inverted, binding.usage],
      [id, signal, name, inverted, usage]);
    const opened = await run("search", "open", inverted ? JSON.stringify(hit) : id);
    await assertSelection(page, hit, opened.selection);

    await page.locator('[data-path-selection="ends"]').click();
    const key = JSON.stringify([id, signal, name, inverted, usage]);
    assert.deepEqual((await run("path", "draft")).ends, [key]);
    await run("path", "apply");
    const rows = (await run("path", "report", "ends")).entries;
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.deepEqual([row.key, row.id, row.copyName], [key, id, name]);
    assert.equal(row.label, name + " / " + signal + (inverted ? " (inverted)" : ""));
    assert.ok(row.identity.endsWith(usage + " · " + (inverted ? "inverted" : "positive")));
    assert.equal((await run("path", "copy", key)).text, name);
    // The two drivers share a node. A change of phase alone changes the selection.
    if (usage === "driver") {
      const other = await find(inverted ? "demo/neither" : "demo/either", id);
      await assertSelection(page, other, (await run("search", "open", id)).selection);
    } else await run("selection", "set", "n1");
    const located = await run("path", "locate", key);
    assert.deepEqual([located.id, located.location, located.selectionChanged], [id, "object", true]);
    await assertSelection(page, hit, (await run("selection", "get")).selection);
    assert.equal((await run("path", "locate", key)).selectionChanged, false);
    await run("path", "clear");
  }
  // Same source and object IDs, different graph. A stale positive hit must
  // neither replace the new inverted selection nor produce duplicate failures.
  const { added } = await run("aig", "add", project + "/examples/aig_mapped_names.blif");
  await run("module", "open", added[0].id);
  const current = await find("demo/either", mappedDriverId);
  assert.notEqual(current.graphId, positive.graphId);
  await assertSelection(page, current, (await run("search", "open", current.id)).selection);
  const stale = await command("search", "open", JSON.stringify(positive));
  await assertSelection(page, current, (await run("selection", "get")).selection);
  await assertCommandFailure(page, run, stale, current, "search open", "STALE_REFERENCE", /belongs to another workspace/);
}

export async function verifyAigPathCommands({ page, project, command }) {
  const run = async (...args) => {
    const reply = await command(...args);
    assert.equal(reply.status, "committed", JSON.stringify(reply));
    return reply.result;
  };
  const path = (...args) => run("path", ...args);
  const close = () => page.locator('#pathReportDialog [data-path-action="close-report"]').click();
  const select = () => run("selection", "get").then(result => result.selection?.id);
  const source = ".model m\n.inputs n2 n3\n.outputs y\n.names n2 n3 y\n11 1\n.end";
  const opened = await run("aig", "open", "--text", source, "--name", "same.blif");
  await path("apply", "--to", "po0");
  await path("distances", "n2");
  const starts = await path("report", "starts");
  assert.deepEqual(starts.entries.filter(row => row.reachable).map(row => row.id), ["n2"]);
  assert.equal((await path("copy", "n2")).text, "n3");
  assert.equal((await path("locate", "n2")).id, "n2");
  assert.equal(await select(), "n2");
  await path("report", "levels");
  const failure = await command("path", "locate", "y");
  assert.equal(failure.error.code, "AMBIGUOUS_ENDPOINT");
  assert.deepEqual(failure.error.candidates.map(row => row.id).sort(), ["n3", "po0"]);
  assert.equal(await select(), "n2");
  await assertCommandFailure(page, run, failure, opened, "path locate", "AMBIGUOUS_ENDPOINT", /Ambiguous report item/);
  await page.locator("#showPathButton").click();
  await page.locator("[data-path-filter]").fill("missing_name");
  await close();
  const filtered = await path("report", "levels");
  assert.deepEqual([filtered.filter, filtered.reported, filtered.matching, filtered.entries.length], ["missing_name", 4, 0, 0]);
  assert.equal((await path("report", "levels", "--clear-filter")).entries.length, 4);

  await run("aig", "open", project + "/examples/aig_mapped_names.blif");
  assert.deepEqual((await path("add", "start", "n0")).starts, ["n1"]);
  await path("remove", "start", "n0");
  await run("focus", "replace", "n1", "n2");
  for (const [term, count] of [["n0", 1], ["demo/input_b", 1], ["pi", 2], ["n1", 2]]) {
    assert.equal((await run("focus", "list", "--filter", term)).roots.length, count);
  }
  await page.locator("#focusedRootsMenu > summary").click();
  await page.locator("#focusedRootsFilter").fill("zzzzz");
  await page.keyboard.press("Escape");
  await page.locator("#focusedRootPreview").filter({ hasText: "n1 · hidden by filter" }).waitFor();
  assert.equal((await run("focus", "list")).active, "n2");
  await run("focus", "clear");
  const ref = (await path("find", "demo/neither")).entries.find(row => row.displayId === mappedDriverId);
  await path("apply", "--to", ref.key);
  await path("report", "ends");
  assert.equal((await path("copy", ref.key)).text, "demo/neither");
  await path("locate", ref.key);
  const details = await page.locator(`[data-aig-inspected-id="${mappedDriverId}"]`).innerText();
  assert.match(details, /demo\/neither[\s\S]*n3[\s\S]*Driver[\s\S]*Positive/);
  await path("apply", "--from", "n1", "--to", "po0");
  await close();
  await run("selection", "set", "n1");
  const [boundary] = (await path("report", "boundaries")).entries;
  const receipt = await path("locate", boundary.id);
  assert.equal(receipt.location, "display-boundary");
  assert.equal(receipt.selectionChanged, false);
  assert.equal(await select(), "n1");
  await path("apply", "--from", "po1", "--to", "po0");
  await close();
  await page.getByRole("button", { name: "Edit endpoints" }).click();
  await page.locator("#pathFind:focus").waitFor();
  assert.equal(await page.locator("#pathReportDialog").isVisible(), false);
  assert.deepEqual((await path("draft")).starts, ["po1"]);
  await page.locator("#showPathButton").click();
  await close();
  await path("clear");
  await verifyPairedPhases({ page, project, command, run });
}
