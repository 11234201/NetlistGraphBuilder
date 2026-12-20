import assert from "node:assert/strict";
import test from "node:test";
import { createRemoteAigNavigation } from "../../src/app/remote_aig_navigation.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigQuery } from "../../src/domains/aig/aig_query.js";
import { blifCoverRows } from "../../src/domains/aig/blif_parser.js";
import { importAigDocument } from "../../src/domains/aig/parse_runtime.js";
import { createModuleWorker } from "../helpers/module_worker.js";

const location = ref => [ref.line, ref.column];
const workerFactory = () => createModuleWorker(new URL("../../src/domains/aig/parse_worker.js", import.meta.url));

test("ABC output ports and their input edges report independent positions to inspect", async () => {
  for (const style of ["solid", "dotted"]) {
    const { model, analysis } = importAigSource(["digraph {", "p [shape=triangle];", "o [shape=invtriangle];",
      "  o -> p [dir=back,style=" + style + "];", "}"].join("\n"));
    const query = createAigQuery(model, analysis);
    const execute = createRemoteAigNavigation({ navigation: { object: query.getObject, connections: query.connections, analysis: () => ({}) } });
    const ref = async id => (await execute({ name: "inspect show", args: [id], opts: { tab: "source" } }, {})).source.sourceRefs[0];
    assert.deepEqual(location(await ref("po0")), [3, 1]);
    const edge = await ref("po0:0");
    assert.equal(edge.inverted, style === "dotted");
    assert.deepEqual(location(edge), [4, 3]);
  }
});

test("continued BLIF declarations keep directive and token coordinates across comments", async () => {
  const lines = [".model cont", ".inputs a \\", "    b \\", "# comment", "  c # end", ".outputs \\",
    "   y", ".names b \\", "   c y", "11 1", ".end"];
  for (const newline of ["\n", "\r\n"]) {
    const { model, source } = importAigSource(lines.join(newline));
    const ref = (kind, id) => model.nodes.find(n => n.kind === kind && n.sourceRefs[0].id === id).sourceRefs[0];
    assert.deepEqual(location(source.declarations[1]), [2, 1]);
    assert.deepEqual(location(ref("pi", "b")), [3, 5]);
    assert.deepEqual(location(ref("pi", "c")), [5, 3]);
    assert.deepEqual(location(ref("po", "y")), [7, 4]);
    assert.deepEqual(location(ref("and", "y")), [9, 6]);
    const input = model.edges.find(edge => edge.sourceRefs[0].id === "c");
    assert.deepEqual(location(input.sourceRefs[0]), [9, 4]);
  }
  const text = lines.join("\r\n").replace("  c #", "  b #");
  await assert.rejects(importAigDocument({ text, name: "bad.blif" }, { workerFactory }), error =>
    error.diagnostic.file === "bad.blif" && error.diagnostic.line === 5 && error.diagnostic.column === 3 &&
    error.stack.includes("checkNames") && /Duplicate input/.test(error.message));
  assert.throws(() => importAigSource(lines.join("\n").replace("   c y", "   missing y")), error =>
    error.code === "aig.undefined-input" && error.diagnostic.line === 9 && error.diagnostic.column === 4);
});

test("duplicate cover runs preserve each source row and the first conflicting location", async () => {
  const text = ".model rows\n.inputs a\n.outputs y\n.names a y\n" + "1 1\n".repeat(150000) + " 1 1\n1 1\n.end\n";
  const { model: { source, model } } = await importAigDocument({ text, name: "rows.blif" }, { workerFactory });
  const table = source.declarations[3];
  assert.equal(model.nodes.length, 2);
  assert.equal(table.rows.length, 3);
  assert.equal(table.rows[0].repeat, 150000);
  let count = 0;
  for (const row of blifCoverRows(table)) {
    assert.equal(row.line, 5 + count);
    assert.equal(row.column, count++ === 150000 ? 2 : 1);
  }
  assert.equal(count, 150002);
  assert.throws(() => importAigSource(text.replace(" 1 1\n", " 1 0\n 1 0\n")), error =>
    error.code === "blif.cover-phase" && error.diagnostic.line === 150005 && error.diagnostic.column === 2);
});

function tree(size, reversed, normalizationVersion) {
  const names = [];
  for (let i = 1; i < size * 2; i++) {
    const inputs = i < size ? "p" + (2 * i) + " p" + (2 * i + 1) : "a b";
    names.push(".names " + inputs + " p" + i + "\n11 1");
  }
  return importAigSource([".model sym", ".inputs a b", ".outputs p1",
    ...(reversed ? names.reverse() : names), ".end"].join("\n"), { normalizationVersion }).model;
}

for (const version of [2, 3]) test("v" + version + " keeps all source bindings and slots of a symmetric 66-node tree within the work budget", () => {
  const identity = model => ({
    nodes: model.nodes.map(n => [n.id, n.sourceRefs[0].id]),
    edges: model.edges.map(e => [e.id, e.source, e.target, e.slot, e.inverted, e.sourceRefs[0].id, e.sourceRefs[0].slot])
  });
  const model = tree(32, false, version);
  assert.equal(model.nodes.length, 66);
  assert.equal(model.edges.length, 127);
  assert.equal(model.normalizationVersion, version);
  assert.equal(new Set(model.nodes.filter(n => n.kind === "and").map(n => n.sourceRefs[0].id)).size, 63);
  assert.deepEqual(identity(model), identity(tree(32, true, version)));
});
