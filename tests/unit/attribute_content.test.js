import test from "node:test";
import assert from "node:assert/strict";
import { inspectGraphNode } from "../../src/analysis/graphInspector.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { describeAttributeContent } from "../../src/ui/attributesPanel.js";
import { renderObjectDetails } from "../../src/ui/objectDetailsPanel.js";

function inspect(body, pick, overrides) {
  const graph = buildSchematicGraph(parseVerilog(`module t(input a,b,output y); ${body} endmodule`).modules[0], { overrides });
  return inspectGraphNode(graph, graph.nodes.find(pick));
}

test("scalar expression and port omit instance placeholders and irrelevant type rows", () => {
  const expression = inspect("assign y=a^b;", node => node.operatorInfo?.origin === "expression");
  assert.equal(describeAttributeContent(expression).state, "inapplicable");
  const html = renderObjectDetails(expression);
  assert.match(html, /Definition &amp; inference/);
  assert.doesNotMatch(html, /No attributes|Instance attributes|Cell type/);
  const port = inspect("BUF u(.A(a),.Y(y));", node => node.kind === "input");
  assert.doesNotMatch(renderObjectDetails(port), /<dt>(Gate|Cell type|Inference)<\/dt>/);
});

test("legacy display overrides are labeled separately from real type and remote properties", () => {
  const inspectBuffer = overrides => inspect("BUF u(.A(a),.Y(y));", n => n.id === "cell:u", overrides);
  const source = inspectBuffer();
  const overridden = inspectBuffer({ nodeProperties: { "cell:u": {
    gateKind: "pretty-gate", subtitle: "pretty-type", inferenceSource: "<custom>" } } });
  const visible = new Map(overridden.displaySummary);
  assert.equal(visible.get("Cell type"), "BUF");
  for (const key of ["Inference", "Gate"]) assert.equal(visible.get(key), new Map(source.displaySummary).get(key));
  assert.match(visible.get("Display override"), /pretty-type.*pretty-gate.*<custom>/);
  assert.deepEqual(overridden.definitionRows, [["Inference", "<custom>"]]);
  const html = renderObjectDetails(overridden);
  assert.match(html, /&lt;custom&gt;/);
  assert.doesNotMatch(html, /<custom>|Definition &amp; inference/);
  assert.equal(html.match(/No attributes/g)?.length, 1);
});

test("annotations retain same-key conflicts in their own declaration, with escaped provenance", () => {
  const row = { category: "<custom>", key: "Inference", line: 42, value: "<one>" };
  const inspection = { kind: "cell", summary: [], referencedModuleName: "child<&",
    attributes: [row, { ...row, value: "two" }, row], moduleAttributes: [{ ...row, value: "three" }],
    pinSignals: [{ pin: "D", name: "d", width: 8 }], connections: [] };
  const html = renderObjectDetails(inspection).split("data-object-attributes")[1];
  assert.equal(html.match(/Multiple values/g).length, 3);
  assert.equal(html.match(/line 42/g).length, 4);
  assert.match(html, /Instance attributes[^]*Module attributes[^]*Pin signals/);
  assert.match(html, /child&lt;&amp;/);
  assert.doesNotMatch(html, /<one>|<custom>|child<&/);
  const net = renderObjectDetails({ kind: "net", summary: [], attributes: [row, { ...row, value: "two" }],
    attributeOrigins: ["a", "b"] });
  assert.doesNotMatch(net, /Multiple values/);
});

test("only a queried empty object with no other content needs an empty prompt", () => {
  const selection = { kind: "cell", summary: [], connections: [], referencedModuleName: "child", moduleAttributes: [] };
  for (const [extra, expected] of [[{}, "not-queried"], [{ attributes: [] }, "empty"],
    [{ attributeState: "unavailable" }, "unavailable"], [{ attributes: [{ key: "x", value: 0 }] }, "available"]]) {
    const inspection = { ...selection, ...extra };
    assert.equal(describeAttributeContent(inspection).state, expected);
    assert.equal(renderObjectDetails(inspection).match(/No attributes|No module attributes/g)?.length || 0, Number(expected === "empty"));
  }
});
