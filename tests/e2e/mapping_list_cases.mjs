import assert from "node:assert/strict";
import { createMockEdaProvider, traceMockSubgraph } from "../../tools/mock_eda_provider.mjs";
import { createMockMappingModule } from "../../tools/mock_provider_mapping_fixture.mjs";
import { readFailureLog } from "./inspector_test_helpers.mjs";

const copies = Array.from({ length: 51 }, (_, i) => String(i + 1).padStart(2, "0"));
const rename = (name, number) => number === "01" ? name : name + "_" + number;
const renamed = number => ref => ({ ...ref, canonicalId: rename(ref.canonicalId, number), displayName: rename(ref.displayName, number) });

function repeatedModule(graph) {
  const result = { ...graph };
  for (const key of ["ports", "nets", "cells"]) {
    result[key] = copies.flatMap(number => graph[key].map(renamed(number)));
  }
  result.connections = copies.flatMap(number => graph.connections.map(edge => ({
    ...edge, cellId: rename(edge.cellId, number), signal: renamed(number)(edge.signal)
  })));
  return result;
}

function repeatedMapping(mapping) {
  const groups = copies.flatMap(number => mapping.groups.map(group => ({
    ...group, id: group.id + "_" + number, from: group.from.map(renamed(number)), to: group.to.map(renamed(number))
  })));
  // A real oversize region exercises the Focused root budget with a valid
  // correspondence, leaving group 51 as the normal 2:3 navigation target.
  const large = groups.find(group => group.id === "restructured_50");
  const extra = groups.filter(group => !group.change).slice(1, 32);
  for (const group of extra) {
    large.from.push(...group.from);
    large.to.push(...group.to);
  }
  return { ...mapping, groups: groups.filter(group => !extra.includes(group)) };
}

// Keep the real snapshot transport, validation, history and Compare commands.
// Only the test Provider changes, with 51 independently wired subcircuits.
export function createMappingListProvider(token) {
  const source = createMockEdaProvider({ token, mappingFixture: true });
  let publish;
  return createMockEdaProvider({ token, testControls: true, adapter: {
    subscribe(callback) { publish = callback; },
    revision: source.revision,
    advanceRevision() {
      const newRevision = source.advanceRevision();
      publish({ type: "revision.changed", designId: "mock-chip", newRevision,
        changeSummary: "Updated mapping fixture", cellMappingAvailable: true });
      return newRevision;
    },
    async dispatch(method, params) {
      if (method === "design.traceSubgraph" && params.moduleName === "mapping_top") {
        return traceMockSubgraph(repeatedModule(createMockMappingModule(params.revision)), params);
      }
      const value = await source.dispatch(method, params);
      if (method === "design.getModuleGraph" && params.moduleName === "mapping_top") return repeatedModule(value);
      if (method === "design.getRevisionMapping") return { ...value, mapping: repeatedMapping(value.mapping) };
      return value;
    }
  } });
}

export async function checkMappingLists({ page, mapping, mappingButton, kinds, command, until, inspectMounts, settled, expectHit, screenshot }) {
  const column = kind => mapping.locator('[data-mapping-kind="' + kind + '"]');
  const group = (kind, number) => column(kind).locator('[data-mapping-group="provider:' + kind + "_" + number + '"]');
  const cameras = async () => (await inspectMounts()).map(mount => mount.transform);
  const initial = await cameras();
  assert.equal(await mapping.locator("[data-mapping-page]").count(), 0);
  for (const kind of kinds) {
    const section = column(kind);
    assert.match(await section.locator("h4").innerText(), /\(51\)/);
    assert.ok(await section.locator("[data-mapping-group]").count() < 24);
    await section.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await expectHit(group(kind, "50"));
    await expectHit(group(kind, "51"));
    assert.equal(await group(kind, "51").evaluate(node => node.closest("li").dataset.listIndex), "50");
  }
  await mapping.screenshot({ path: screenshot });
  const restructured = column("restructured"), term = restructured.locator("[data-list-filter]");
  const retained = await group("added", "51").elementHandle();
  await term.fill("merge2_51");
  await until(async () => await restructured.locator("[data-mapping-group]").count() === 1, "Search a non-first mapped cell");
  assert.ok(await retained.evaluate(node => node.isConnected), "changing one filter keeps the other columns mounted");
  const filter = mapping.locator("[data-mapping-filter]");
  await filter.selectOption("removed");
  assert.equal(await mapping.locator("[data-mapping-kind]").count(), 1);
  await filter.selectOption("all");
  assert.equal(await term.inputValue(), "merge2_51");
  await page.locator("#closeMappingButton").click();
  assert.equal(await page.locator("#mappingDrawer [data-continuous-list]").count(), 0);
  await mappingButton.click();
  await settled();
  for (const kind of kinds) await group(kind, "51").waitFor();
  assert.equal(await term.inputValue(), "merge2_51");
  assert.deepEqual(await cameras(), initial);
  await term.fill("");
  await group("restructured", "50").click();
  await mapping.locator("[data-mapping-status]").filter({ hasText: "Could not focus" }).waitFor();
  const { visible: [record], entries } = await readFailureLog(page, "warning", "compare.mapping-focus-budget", 1);
  assert.equal(record.operation, "compare.mapping.focus");
  assert.equal(record.groupId, "provider:restructured_50");
  assert.ok(record.error.stack && record.retainedPreviousMapping);
  assert.deepEqual([record.fromRevision, record.toRevision], [1, 2]);
  assert.deepEqual(entries.filter(row => row.details?.code === record.code).map(row => row.details), [record]);
  await mappingButton.click();
  const unaffected = await group("removed", "51").elementHandle();
  const go = restructured.locator("[data-list-go]");
  await go.fill("51");
  await go.press("Enter");
  const final = group("restructured", "51");
  assert.ok(await final.evaluate(node => document.activeElement === node));
  await final.press("Enter");
  await until(async () => {
    assert.doesNotMatch(await mapping.locator("[data-mapping-status]").textContent(), /Could not focus/);
    const a = await command("focus", "list", "--side", "A");
    const b = await command("focus", "list", "--side", "B");
    return a.mode === "focused" && b.mode === "focused" &&
      [...a.roots].sort().join() === "cell:split0_51,cell:split1_51" &&
      [...b.roots].sort().join() === "cell:merge0_51,cell:merge1_51,cell:merge2_51";
  }, "Focused group 51 on both sides", 60000);
  await settled();
  assert.ok(await unaffected.evaluate(node => node.isConnected), "focus commit preserves unchanged categories");
  return { categories: kinds.length, groupsPerCategory: 51, camerasRetained: true, deltaRoots: [2, 3], originalFailure: true };
}
