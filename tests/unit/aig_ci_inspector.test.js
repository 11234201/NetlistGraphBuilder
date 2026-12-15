import test from "node:test";
import assert from "node:assert/strict";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigQuery } from "../../src/domains/aig/aig_query.js";
import { renderAigInspector } from "../../src/ui/aig_panels.js";

const blif = ".model ci\n.inputs node_30 clk\n.outputs y\n.names node_30 clk y\n11 1\n.end";
const workspace = text => {
  const document = importAigSource(blif, { name: "ci.blif", levelFile: { name: 'ci<&".csv', text } });
  return { document, query: createAigQuery(document.model, document.analysis) };
};
const pi = value => value.document.model.nodes.find(node => node.kind === "pi" && node.sourceRefs.some(ref => ref.id === "node_30"));

test("CI Inspector preserves ordered raw values and escaped prototype-like fields independently of the display label", () => {
  const value = workspace('ci,score,newCiLv,__proto__,constructor,"<extra>"\nnode_30,1.20,005,,text," <script> & "');
  const before = JSON.stringify(value.document);
  const html = renderAigInspector(value, { selectedId: pi(value).id, tab: "analysis" });
  assert.match(html, /CI input data/);
  assert.match(html, /Source CI<\/dt><dd><code>node_30/);
  assert.match(html, /Input newCiLv<\/dt><dd><code>5/);
  assert.match(html, /ci&lt;&amp;&quot;\.csv/);
  assert.match(html, /class="aig-ci-value">1\.20<\/code>/);
  assert.match(html, /class="aig-ci-value">005<\/code>/);
  assert.match(html, /scope="row">__proto__<\/th><td><code class="aig-ci-value"><\/code>/);
  assert.match(html, /scope="row">constructor/);
  assert.match(html, /&lt;extra&gt;/);
  assert.match(html, /class="aig-ci-value"> &lt;script&gt; &amp; <\/code>/);
  assert.doesNotMatch(html, /<script>|Reported AT level/);
  assert.ok(html.indexOf('scope="row">score') < html.indexOf('scope="row">newCiLv'));
  assert.equal(JSON.stringify(value.document), before);
  const missing = value.document.model.nodes.find(node => node.kind === "pi" && node.id !== pi(value).id);
  assert.doesNotMatch(renderAigInspector(value, { selectedId: missing.id, tab: "analysis" }), /data-aig-ci-input/);
  assert.doesNotMatch(renderAigInspector(value, { selectedId: pi(value).id, tab: "source" }), /data-aig-ci-input/);
});

test("a long CI table stays folded until requested and exposes every original field by index", () => {
  const names = ["ci", "newCiLv", ...Array.from({ length: 205 }, (_, i) => `metric${i}`)];
  const values = ["node_30", "2", ...Array.from({ length: 205 }, (_, i) => `value${i}`)];
  const value = workspace(`${names.join(",")}\n${values.join(",")}`);
  const selected = pi(value);
  const lists = [];
  const collapsed = renderAigInspector(value, { selectedId: selected.id, tab: "analysis" });
  assert.doesNotMatch(collapsed, /scope="row"|data-aig-page/);
  renderAigInspector(value, { selectedId: selected.id, tab: "analysis", lists, ciExpanded: true });
  const [list] = lists;
  assert.equal(list.count, 207);
  assert.equal(list.folded, false);
  assert.equal(list.keyAt(206), 206);
  assert.match(list.textAt(206), /metric204 value204/);
  assert.match(list.renderRow(206), /data-aig-ci-field="206"/);
  const rendered = [];
  for (let page = 0; page < 3; page++) {
    const html = renderAigInspector(value, { selectedId: selected.id, tab: "analysis", page, ciExpanded: true });
    const matches = [...html.matchAll(/scope="row">([^<]+)<\/th>/g)].map(match => match[1]);
    assert.ok(matches.length <= 100);
    assert.match(html, /data-aig-total="207"/);
    rendered.push(...matches);
  }
  assert.deepEqual(rendered, names);
  assert.equal(selected.ciInputData.fields.length, 207);
});
