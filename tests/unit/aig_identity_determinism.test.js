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

test("equal canonical structures choose the same full-source identities after declaration and array permutations", () => {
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

test("the symmetry tie uses complete source names rather than colliding numeric display labels", () => {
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

test("legacy IDs remain reproducible for archive migration and nonambiguous graph identities stay unchanged", () => {
  const ambiguous=source([...tables].reverse());
  const current=importAigSource(ambiguous,{format:"blif"}).model;
  const legacy=importAigSource(ambiguous,{format:"blif",normalizationVersion:1}).model;
  assert.equal(current.normalizationVersion,2);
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
