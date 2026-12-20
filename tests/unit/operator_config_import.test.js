import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import * as config from "../../src/infer/cellConfig.js";
import { createCellConfigUseCases } from "../../src/domains/netlist/cell_config_use_cases.js";
import { createRemoteCellConfigImport } from "../../src/app/remote_cell_config.js";

const fixture = name => config.parseCellConfig(readFileSync(new URL("../fixtures/multibit/" + name + "_cell_config.json", import.meta.url), "utf8"));
const mux = fixture("01_vector_mux"), selectors = fixture("p8_selector");
const bundle = operatorProfiles => ({ ...config.createEmptyCellConfig(), operatorProfiles });

test("operator-only configs merge by type, round-trip and remain actionable after the last cell is removed", () => {
  const left = config.mergeCellConfigs(mux, selectors);
  const right = config.mergeCellConfigs(selectors, mux);
  assert.deepEqual(left.conflicts, []);
  assert.deepEqual(left, right);
  const merged = config.parseCellConfig(config.serializeCellConfig(left.bundle));
  assert.deepEqual(merged.operatorProfiles.definitions, { ...mux.operatorProfiles.definitions, ...selectors.operatorProfiles.definitions });
  assert.deepEqual(merged.operatorProfiles.properties, { ...mux.operatorProfiles.properties, ...selectors.operatorProfiles.properties });
  const updated = config.setCellConfigDefinition(merged, "BUF", { gateKind: "BUF", pins: {} });
  assert.equal(config.summarizeCellConfig(config.removeCellConfigDefinition(updated, "BUF")).operators, 3);
  for (const profiles of [{ logicalConstants: false }, { logicalConstants: true }, { namespaces: [] }]) {
    assert.equal(config.summarizeCellConfig(bundle(profiles)).settings, 1);
  }
  assert.equal(config.summarizeCellConfig(bundle({ definitions: {}, aliases: [] })).hasData, false);
});

test("remote profile conflicts require explicit replace and save failures preserve the original config", async () => {
  let current = bundle({ aliases: [{ type: "X", family: "ADD" }, { type: "Y", family: "AND" }],
    namespaces: ["A_"], logicalConstants: true });
  const before = structuredClone(current);
  const incoming = bundle({ aliases: [{ type: "X", family: "MUX" }], namespaces: [], logicalConstants: false });
  const failure = new Error("quota");
  let blocked = true, saved = 0;
  const apply = createRemoteCellConfigImport({
    useCases: createCellConfigUseCases({ save(value) { if (blocked) throw failure; saved++; return value; } }),
    read: () => current, write: next => { current = next; }, refresh() {}
  });
  const file = { text: JSON.stringify(incoming) };
  await assert.rejects(apply(file, {}), error => error.code === "CELL_CONFIG_CONFLICT" && error.candidates.length === 3);
  await assert.rejects(apply(file, { "on-conflict": "replace", signal: AbortSignal.abort() }), { name: "AbortError" });
  await assert.rejects(apply(file, { "on-conflict": "replace" }), error => error === failure);
  assert.deepEqual(current, before);
  blocked = false;
  await apply(file, { "on-conflict": "replace" });
  assert.equal(saved, 1);
  assert.deepEqual(current.operatorProfiles, { ...incoming.operatorProfiles, aliases: [...incoming.operatorProfiles.aliases, before.operatorProfiles.aliases[1]] });
});

test("operator merge checks cross-field conflicts and enforces the post-merge profile budget", () => {
  const alias = bundle({ aliases: [{ type: "OP_MUX", family: "ADD" }] });
  for (const [a, b] of [[mux, alias], [alias, mux]]) {
    const result = config.mergeCellConfigs(a, b);
    assert.ok(result.conflicts.some(value => value.includes("OP_MUX")));
    assert.deepEqual(result.bundle.operatorProfiles.definitions?.OP_MUX, b.operatorProfiles.definitions?.OP_MUX);
    assert.deepEqual(result.bundle.operatorProfiles.aliases?.[0], b.operatorProfiles.aliases?.[0]);
  }
  const full = bundle({ aliases: Array.from({ length: 256 }, (_, i) => ({ type: "T" + i, family: "ADD" })) });
  assert.throws(() => config.mergeCellConfigs(full, alias), /profile aliases/);
});
