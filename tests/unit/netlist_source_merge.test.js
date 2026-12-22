import assert from "node:assert/strict";
import test from "node:test";
import { mergeNetlistSources, parseNetlistSource, prepareNetlistSources, readNetlistSources }
  from "../../src/domains/netlist/design_merge.js";
import { netlistFeature } from "../../src/domains/netlist/netlist_feature.js";
import { buildModuleHierarchy } from "../../src/domains/netlist/module_hierarchy.js";
import { createFileIrReader, encodeFileIrFrames } from "../../src/foundation/file_ir_frames.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

function design(tag) {
  return { name: tag + ".v", text: `// module: leaf, type = attr, version = "${tag}"
module leaf(input [3:0] a, output y);
  wire \\n.尾 ;
  assign \\n.尾 = a[2];
  MYSTERY_79 \\g/${tag} (.A(\\n.尾 ), .Y(y));
endmodule
module tc(input [3:0] in0, output out0); leaf sub(.a(in0), .y(out0)); endmodule
module unique_${tag}(); endmodule
\`include "missing.v"
` };
}

function fromFrames(file) {
  const options = { id: file.name, kind: "netlist" };
  const read = createFileIrReader(options);
  let parsed;
  for (const frame of encodeFileIrFrames(parseVerilog(file.text), options)) parsed = read(JSON.parse(JSON.stringify(frame)));
  return { name: file.name, size: file.text.length, parsed };
}

test("each local and decoded ordering parses each new text once and retains source-local structure", () => {
  const first = design("before"), next = design("after");
  const context = { documentId: "current", sourceRevision: 2 };
  const expected = mergeNetlistSources([first, next], context);
  for (const a of [first, fromFrames(first)]) for (const b of [next, fromFrames(next)]) {
    const calls = [];
    const parse = text => { calls.push(text); return parseVerilog(text); };
    const previous = netlistFeature.importSource(a, {}, parse);
    const prefix = readNetlistSources(previous);
    const oldModule = previous.model.modules[0];
    const { documentEnvelope: document, sources } = prepareNetlistSources([...prefix, b], context, parse);
    assert.deepEqual(calls, [a.text, b.text].filter(Boolean));
    assert.deepEqual(document, expected);
    assert.equal(document.source.size, first.text.length + next.text.length);
    assert.equal(document.model.modules.length, 6);
    assert.equal(sources[0], prefix[0]);
    assert.equal(sources, readNetlistSources(document));
    assert.ok(Object.isFrozen(sources) && Object.isFrozen(sources[0].parsed.modules[0]));
    assert.equal(Object.hasOwn(sources[0], "text"), false);
    assert.equal(oldModule.name, "leaf");
    assert.equal(oldModule.sourceFile, undefined);
    assert.equal(oldModule.span, document.model.modules[0].span);
    assert.equal(oldModule.cells, document.model.modules[0].cells);
    assert.equal(previous.diagnostics[0].sourceFile, undefined);
    assert.deepEqual(document.diagnostics.map(d => d.sourceFile), ["before.v", "after.v"]);
    const hierarchy = buildModuleHierarchy(document.model);
    const index = netlistFeature.buildSearchIndex(document);
    for (const tag of ["before", "after"]) {
      const leafName = `leaf [${tag}.v]`;
      const root = hierarchy.find(item => item.moduleName === `tc [${tag}.v]`);
      assert.equal(root.children[0].moduleName, leafName);
      const leaf = document.model.modules.find(item => item.name === leafName);
      assert.equal(leaf.attributes[0].value, tag);
      assert.equal(leaf.ports[0].range.width, 4);
      assert.equal(leaf.assigns[0].lhsDisplayName, "\\n.尾");
      assert.equal(leaf.assigns[0].rhsConnection.selector.index, 2);
      const entry = index.find(item => item.target?.name === "g/" + tag);
      assert.equal(entry.label, "\\g/" + tag);
      assert.deepEqual(entry.objectRef, { documentId: "current", unitId: leafName, kind: "cell", localId: "g/" + tag });
      const node = buildSchematicGraph(leaf).nodes.find(item => item.kind === "cell");
      assert.equal(node.gateKind, "blackbox");
      assert.equal(node.inferenceSource, "unknown");
    }
  }
});

test("one raw group reused twice never receives the names of either assembled document", () => {
  const file = { name: "dir/x.v", text: "module top(); endmodule module top(); endmodule" };
  const raw = parseVerilog(file.text), base = structuredClone(raw);
  const source = parseNetlistSource(file, () => raw);
  const first = netlistFeature.importSource(source, {}, assert.fail);
  const pair = mergeNetlistSources([source, source], {}, assert.fail);
  assert.deepEqual(raw, base);
  assert.equal(first.source.name, "dir/x.v");
  assert.deepEqual(first.model.modules.map(m => m.name), ["top #1", "top #2"]);
  assert.deepEqual(pair.model.modules.map(m => m.name),
    ["top [x.v]", "top [x.v] #2", "top [x.v (2)]", "top [x.v (2)] #2"]);
  assert.deepEqual(source.parsed.modules.map(m => m.name), ["top", "top"]);
  assert.equal(mergeNetlistSources([source]).source.name, "x.v");
  assert.equal(readNetlistSources({ ...pair }), null);
});

test("invalid and previously disambiguated sources cannot be dropped or reparsed as text", () => {
  const initial = prepareNetlistSources([design("before"), design("after")]);
  const file = fromFrames(design("extra"));
  for (const bad of [null, { ...file, size: -1 }, { ...file, parsed: null },
    { ...file, parsed: initial.documentEnvelope.model }, { ...file, parsed: { ...file.parsed, provider: {} } },
    { ...file, parsed: { modules: [null], diagnostics: [] } }]) {
    if (bad) Object.defineProperty(bad, "text", { get: () => assert.fail("unexpected read") });
    assert.throws(() => prepareNetlistSources([...initial.sources, bad], {}, assert.fail), { code: "netlist.invalid-source" });
  }
  const original = Object.assign(new SyntaxError("injected"), { line: 9 });
  assert.throws(() => mergeNetlistSources([...initial.sources, design("next")], {}, () => { throw original; }),
    error => error === original);
  assert.equal(readNetlistSources(initial.documentEnvelope), initial.sources);
  assert.deepEqual(mergeNetlistSources(initial.sources, {}, assert.fail), initial.documentEnvelope);
});
