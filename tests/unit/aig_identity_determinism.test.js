import assert from "node:assert/strict";
import test from "node:test";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { normalizeAig } from "../../src/domains/aig/aig_normalize.js";
import { parseBlifSource } from "../../src/domains/aig/blif_parser.js";
import { adaptAndNotBlif } from "../../src/domains/aig/aig_semantics.js";
import { applyBlifDisplayNames } from "../../src/domains/aig/blif_display_names.js";
import { projectAigDot } from "../../src/domains/aig/aig_projection.js";

const tables = [
  ".names a b node10\n11 1", ".names a b node20\n11 1",
  ".names node10 a node30\n11 1", ".names node20 a node40\n11 1",
  ".names node30 node40 y\n11 1"
];
const source = (items, inputs = "a b") => `.model symmetric\n.inputs ${inputs}\n.outputs y\n${items.join("\n")}\n.end`;
const sourceIdentity = model => ({
  nodes:model.nodes.map(node=>({id:node.id,kind:node.kind,label:node.label,sourceIds:node.sourceRefs.map(ref=>ref.id)})),
  edges:model.edges.map(({sourceRefs,...edge})=>edge)
});

test("numbered definitions retain their identities after declaration and array permutations", () => {
  const text = source(tables);
  const expected = importAigSource(text,{format:"blif"}).model;
  assert.deepEqual(expected.nodes.filter(node=>node.kind==="and").map(node=>[node.id,node.label]),
    [["n3","10"],["n4","20"],["n5","30"],["n6","40"],["n7","y"]]);
  for (let shift=0; shift<tables.length; shift++) {
    const rotated=[...tables.slice(shift),...tables.slice(0,shift)];
    for (const items of [rotated,[...rotated].reverse()]) {
      const actual=importAigSource(source(items,"b a"),{format:"blif"}).model;
      assert.deepEqual(sourceIdentity(actual),sourceIdentity(expected));
      for (const viewStyle of ["abc","standard"])
        assert.equal(projectAigDot(actual,{viewStyle}),projectAigDot(expected,{viewStyle}));
    }
  }
  const raw=adaptAndNotBlif(parseBlifSource(text));
  const permuted={...raw,nodes:[...raw.nodes].reverse().map(node=>({...node,fanins:[...node.fanins].reverse()})),outputs:[...raw.outputs].reverse()};
  const actual=applyBlifDisplayNames(normalizeAig(permuted));
  assert.deepEqual(sourceIdentity(actual),sourceIdentity(expected));
});

test("equal source numbers use complete source names rather than colliding numeric display labels", () => {
  const original=source(tables).replaceAll("node10","left0042").replaceAll("node20","right0042")
    .replaceAll("node30","left0043").replaceAll("node40","right0043");
  const raw=adaptAndNotBlif(parseBlifSource(original));
  const normalized=normalizeAig(raw);
  const reversed=normalizeAig({...raw,nodes:[...raw.nodes].reverse()});
  assert.deepEqual(sourceIdentity(reversed),sourceIdentity(normalized));
  const model=applyBlifDisplayNames(normalized);
  const duplicates=model.nodes.filter(node=>node.label==="0042");
  assert.equal(duplicates.length,2);
  assert.notEqual(duplicates[0].id,duplicates[1].id);
  assert.deepEqual(duplicates.map(node=>node.sourceRefs[0].id),["left0042","right0042"]);
});

test("BLIF source numbers order inputs and gates across prefixes and levels without changing evaluation order", () => {
  const rows = [".names n123 n9 x124\n11 1", ".names x124 n9 x10\n01 1", ".names x10 n123 x2\n11 1",
    ".names x124 alias1\n0 1", ".names x2 n200\n1 1", ".names x10 n30\n1 1"];
  const load = (gates, inputs, outputs) => importAigSource(
    [".model serial", ".inputs " + inputs, ".outputs " + outputs, ...gates, ".end"].join("\n")
  ).model;
  const model = load(rows, "n123 n9", "n200 n30");
  assert.deepEqual(sourceIdentity(load([...rows].reverse(), "n9 n123", "n30 n200")), sourceIdentity(model));
  const ids = Object.fromEntries(model.provenance.map(ref => [ref.id, ref.nodeId]));
  assert.deepEqual(ids, { x2: "n1", n9: "n2", x10: "n3", n123: "n4", x124: "n5",
    alias1: "n5", n200: "n1", n30: "n3" });
  assert.deepEqual(model.nodes.filter(n => n.kind === "po").map(n => [n.label, n.id]), [["n30", "po0"], ["n200", "po1"]]);
  const position = new Map(model.nodes.map((node, index) => [node.id, index]));
  for (const edge of model.edges) assert.ok(position.get(edge.source) < position.get(edge.target));
});

test("BLIF numbers retain precision, spelling and distinct identities even for equal suffixes", () => {
  const high = "9".repeat(350);
  const names = ["x0", "n0012", "n12", "x012", "x12", "z9007199254740992", "a9007199254740993", "z" + high, "a1" + high];
  const { model } = importAigSource([".model numbers", ".inputs " + [...names].reverse().join(" "),
    ".outputs x0", ".end"].join("\n"));
  assert.deepEqual(model.nodes.filter(node => node.kind === "pi").map(node => [node.id, node.label]),
    names.map((name, i) => ["n" + (i + 1), name]));
});

test("an unsupported BLIF numbering version cannot silently select the old numbering", () => {
  assert.throws(() => importAigSource(source(tables), { normalizationVersion: 99, name: "invalid.blif" }), error =>
    error.code === "aig.identity-version" && error.diagnostic.file === "invalid.blif" && error.stack.includes("normalizeAig"));
});

test("legacy IDs remain reproducible for archive migration and nonambiguous graph identities stay unchanged", () => {
  const ambiguous=source([...tables].reverse());
  const current=importAigSource(ambiguous,{format:"blif"}).model;
  const legacy=importAigSource(ambiguous,{format:"blif",normalizationVersion:1}).model;
  assert.equal(current.normalizationVersion,3);
  assert.equal(legacy.normalizationVersion,1);
  const sourceId=(model,id)=>model.nodes.find(node=>node.id===id).sourceRefs[0].id;
  assert.equal(sourceId(legacy,"n3"),"node20");
  assert.equal(sourceId(current,"n3"),"node10");
  const unambiguous=".model m\n.inputs a b\n.outputs n10\n.names a b n10\n11 1\n.end";
  assert.deepEqual(sourceIdentity(importAigSource(unambiguous,{format:"blif"}).model),
    sourceIdentity(importAigSource(unambiguous,{format:"blif",normalizationVersion:1}).model));
  const dot='digraph { edge[dir=back]; p[shape=triangle,label="node42"]; o[shape=invtriangle,label="out"]; o->p; }';
  const abc=importAigSource(dot,{format:"abc-dot"}).model;
  assert.equal(abc.normalizationVersion,1);
  assert.deepEqual(abc,importAigSource(dot,{format:"abc-dot",normalizationVersion:1}).model);
});
