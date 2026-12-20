import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigQuery, buildAigSearchIndex, searchAigIndex, aigSearchWindow } from "../../src/domains/aig/aig_query.js";
import { renderAigInspector, renderAigNavigator } from "../../src/ui/aig_panels.js";
import { readAigNavigatorPage } from "../../src/ui/aig_navigator_rows.js";
import { createNavigationCommands } from "../../src/app/remote_navigation_commands.js";
import { compactAigRow } from "../../src/app/aig_command_rows.js";

const fixture = readFileSync(new URL("../../examples/aig_mapped_names.blif", import.meta.url), "utf8");
function setup(text = fixture) {
  const document = importAigSource(text, { format:"blif" });
  const query = createAigQuery(document.model, document.analysis);
  const searchIndex = buildAigSearchIndex(document.model);
  const scope = { documentId:"test", graphId:"g1", sourceRevision:1 };
  const navigation = {
    read: () => ({ ...scope }), object: query.getObject,
    select(id, focus, mapping) { Object.assign(scope, { selectedId:id, mapping:mapping?.id ? { ...mapping, nodeId:id } : mapping }); }
  };
  const execute = createNavigationCommands({
    domainWorkbench: { navigation, search: (_, term) => aigSearchWindow(searchIndex, term) },
    search: term => searchAigIndex(searchIndex, term)
  });
  return { document, query, searchIndex, scope, run:(name, arg, opts = {}) => execute({ name, args:[arg], opts }) };
}

test("virtual Objects and compact and full commands keep the exact selected driver", async () => {
  const w = setup();
  for (const sort of ["name", "depth", "fanout"]) {
    const options = { tab:"objects", type:"and", query:"demo/neither", sort };
    const lists = [];
    renderAigNavigator(w, { ...options, lists });
    const [row] = readAigNavigatorPage(w, options).entries;
    const index = Number(lists[0].renderRow(0).match(/data-aig-mapping-index="(\d+)"/)[1]);
    assert.equal(w.document.model.nameMappings[index], row.bindings[0]);
    for (const compact of [false, true]) {
      const found = await w.run("search find", options.query, { compact });
      const match = (compact ? found.entries : found).find(hit => hit.id === row.id);
      assert.equal(match.bindings[0].signalId, "n3");
      assert.equal(match.bindings[0].inverted, false);
      const { selection } = await w.run("search open", match.id);
      assert.equal(selection.binding, row.bindings[0]);
      await w.run("selection set", match.id);
      assert.equal(w.scope.mapping, null);
      const bad = { ...match, bindings:[{ ...match.bindings[0], inverted:true }] };
      await assert.rejects(w.run("search open", JSON.stringify(bad)), {code:"STALE_REFERENCE"});
      assert.equal(w.scope.mapping, null);
    }
  }
  const driver = w.document.model.provenance.find(ref => ref.id === "n2").nodeId;
  w.scope.graphId = "g2";
  await assert.rejects(w.run("search open", driver), { code:"STALE_REFERENCE" });
});

test("a physical source without a mapping remains selectable before an inverted alias", async () => {
  const w = setup(".model m\n# a b\n.inputs b\n.outputs y\n.names b a\n0 1\n.names a y\n1 1\n.end");
  const [hit] = await w.run("search find","b");
  const { selection } = await w.run("search open", hit.id);
  assert.equal(selection.binding.id, "b");
  assert.equal(selection.binding.inverted, false);
  assert.match(renderAigNavigator(w, { tab:"objects", type:"pi", query:"b" }), /data-aig-source-index=/);
});

test("compact rows bound folded sources and the last page remains readable", async () => {
  const aliases = Array.from({length:255}, (_, i) => ".names a aux" + i + "\n1 1");
  const w = setup([".model m",".inputs a",".outputs y",...aliases,".names a y","1 1",".end"].join("\n"));
  const [hit] = await w.run("search find","a");
  const short = compactAigRow(hit,w.scope);
  assert.equal(short.sourceCount, 257);
  assert.ok(JSON.stringify(short).length < 600);
  assert.equal(short.text, undefined);
  assert.equal(short.sourceRefs, undefined);
  const all = [];
  for (let page = 1; page <= 3; page++) {
    const reply = await w.run("inspect connections",hit.id,{group:"sources","page-number":page});
    all.push(...reply.items);
  }
  assert.deepEqual(all,hit.sourceRefs);
  await assert.rejects(w.run("inspect connections",hit.id,{group:"sources","page-number":4}), {code:"PAGE_OUT_OF_RANGE"});
});

test("identical shortened endpoint labels expose the physical source, role, ID and slot", () => {
  const w = setup(".model x\n.inputs data42 ctrl42\n.outputs out42\n.names data42 ctrl42 out42\n11 1\n.end");
  const html = renderAigInspector(w, {selectedId:"n3"});
  assert.equal((html.match(/aria-label="(Source|Target) /g) || []).length,6);
  for (const label of ["data42 · Input", "ctrl42 · Input", "out42 · AND · n3", "out42 · Output · po0"])
    assert.ok(html.includes(">" + label));
  assert.doesNotMatch(html, />42<\/button> →/);
});
