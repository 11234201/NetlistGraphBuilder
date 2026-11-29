import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { importAigSource } from "../../src/domains/aig/aig_import.js";

const directory = new URL("../fixtures/aig/epfl/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", directory), "utf8"));
const commit = "82d8cc6910419298e713a46644ed59fd3df53038";
// Pin interfaces separately from the generated manifest so accidental fixture
// substitution cannot silently redefine the corpus's expected size.
const expected = {
  ctrl: [7, 26, 175], int2float: [11, 7, 260], router: [60, 30, 284],
  cavlc: [10, 11, 693], dec: [8, 256, 304], priority: [128, 8, 978],
  i2c: [147, 142, 1357], adder: [256, 129, 1020], bar: [135, 128, 3336]
};
const digest = (algorithm, ...chunks) => {
  const hash = createHash(algorithm);
  for (const chunk of chunks) hash.update(chunk);
  return hash.digest("hex");
};

test("nine pinned original EPFL BLIFs retain upstream bytes and production import interfaces", () => {
  assert.equal(manifest.repository, "https://github.com/lsils/benchmarks");
  assert.equal(manifest.commit, commit);
  assert.equal(manifest.license, "MIT");
  assert.match(readFileSync(new URL("LICENSE", directory), "utf8"), /MIT License[\s\S]*Permission is hereby granted/);
  assert.deepEqual(manifest.cases.map(item => item.id).sort(), Object.keys(expected).map(name => `epfl-${name}`).sort());
  for (const item of manifest.cases) {
    const name = item.id.slice("epfl-".length);
    assert.equal(item.path, `${name}.blif`);
    assert.equal(item.format, "blif");
    assert.equal(item.source.commit, commit);
    assert.equal(item.source.license, "MIT");
    assert.ok(item.source.url.startsWith(`https://raw.githubusercontent.com/lsils/benchmarks/${commit}/`));
    const bytes = readFileSync(new URL(item.path, directory));
    const sha256 = digest("sha256", bytes);
    assert.equal(sha256, item.source.originalSha256, `${name}: source SHA-256`);
    assert.equal(sha256, item.source.derivedSha256, `${name}: identity transfer SHA-256`);
    assert.equal(digest("sha1", `blob ${bytes.length}\0`, bytes), item.source.gitBlob, `${name}: upstream Git blob`);
    const imported = importAigSource(bytes.toString("utf8"), { name: item.path, format: "blif" });
    const declarations = imported.source.declarations;
    const definitions = declarations.filter(row => row.directive === ".names");
    const stats = { inputs: declarations.filter(row => row.directive === ".inputs").reduce((sum, row) => sum + row.arguments.length, 0),
      outputs: declarations.filter(row => row.directive === ".outputs").reduce((sum, row) => sum + row.arguments.length, 0),
      definitions: definitions.length, maxFanin: Math.max(...definitions.map(row => row.arguments.length - 1)) };
    assert.deepEqual([stats.inputs, stats.outputs, stats.definitions], expected[name], `${name}: fixed corpus counts`);
    assert.deepEqual(stats, item.source.originalStats, `${name}: original manifest counts`);
    assert.deepEqual(stats, item.source.derivedStats, `${name}: identity manifest counts`);
    assert.equal(imported.analysis.counts.pi, stats.inputs, `${name}: imported PI count`);
    assert.equal(imported.analysis.counts.po, stats.outputs, `${name}: imported PO count`);
    assert.equal(stats.maxFanin, 2);
    assert.ok(imported.model.edges.every(edge => typeof edge.inverted === "boolean"), `${name}: explicit edge polarity`);
  }
});

test("EPFL 128-bit adder evaluates to the independent 129-bit BigInt arithmetic oracle", () => {
  const { model, analysis } = importAigSource(readFileSync(new URL("adder.blif", directory), "utf8"), { name: "adder.blif", format: "blif" });
  assert.equal(analysis.counts.pi, 256);
  assert.equal(analysis.counts.po, 129);
  assert.equal(analysis.counts.and, 1020);
  const inputs = model.nodes.filter(node => node.kind === "pi");
  const outputs = model.nodes.filter(node => node.kind === "po");
  assert.deepEqual(inputs.map(node => node.label).sort(),
    ["a", "b"].flatMap(name => Array.from({ length: 128 }, (_, bit) => `${name}[${bit}]`)).sort());
  assert.deepEqual(outputs.map(node => node.label).sort(),
    [...Array.from({ length: 128 }, (_, bit) => `f[${bit}]`), "cOut"].sort());
  const evaluate = adderEvaluator(model);
  const mask = (1n << 128n) - 1n;
  const vectors = [[0n, 0n], [mask, 0n], [0n, mask], [mask, mask], [mask, 1n], [1n, mask],
    [BigInt("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), BigInt("0x55555555555555555555555555555555")]];
  // Isolated bit placement and carry through important byte/word boundaries,
  // including the carry-out bit. Both operands exercise symmetric pin binding.
  for (const bit of [0, 1, 7, 8, 15, 16, 31, 32, 63, 64, 95, 96, 126, 127]) {
    const value = 1n << BigInt(bit);
    vectors.push([value, 0n], [0n, value], [value, value], [value - 1n, 1n], [1n, value - 1n]);
  }
  let state = 0x6d2b79f5;
  const random128 = () => {
    let value = 0n;
    for (let word = 0; word < 4; word++) {
      state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
      value = (value << 32n) | BigInt(state >>> 0);
    }
    return value;
  };
  for (let i = 0; i < 32; i++) vectors.push([random128(), random128()]);
  for (const [a, b] of vectors) assert.equal(evaluate(a, b), a + b, `a=${a.toString(16)}, b=${b.toString(16)}`);
});

// Independent Boolean evaluation, not the production analysis or an imported
// simulation utility. Levels define the schedule; PO follows its same-level
// driver. Inversion applies at every use, including cOut and output aliases.
function adderEvaluator(model) {
  const incoming = new Map(model.nodes.map(node => [node.id, []]));
  for (const edge of model.edges) incoming.get(edge.target).push(edge);
  const kindOrder = { pi: 0, constant: 0, and: 1, po: 2 };
  const ordered = [...model.nodes].sort((a, b) => a.level - b.level || kindOrder[a.kind] - kindOrder[b.kind]);
  return (a, b) => {
    const values = new Map();
    let result = 0n;
    for (const node of ordered) {
      let value;
      if (node.kind === "pi") {
        const [, operand, bit] = /^([ab])\[(\d+)\]$/.exec(node.label);
        value = Number(((operand === "a" ? a : b) >> BigInt(bit)) & 1n);
      } else if (node.kind === "constant") {
        assert.equal(node.label, "0"); value = 0;
      } else {
        const bits = incoming.get(node.id).map(edge => {
          assert.ok(values.has(edge.source), `Driver ${edge.source} must precede ${node.id}`);
          return values.get(edge.source) ^ Number(edge.inverted);
        });
        assert.equal(bits.length, node.kind === "and" ? 2 : 1);
        value = node.kind === "and" ? bits[0] & bits[1] : bits[0];
      }
      values.set(node.id, value);
      if (node.kind === "po") {
        const bit = node.label === "cOut" ? 128 : Number(/^f\[(\d+)\]$/.exec(node.label)[1]);
        result |= BigInt(value) << BigInt(bit);
      }
    }
    return result;
  };
}
