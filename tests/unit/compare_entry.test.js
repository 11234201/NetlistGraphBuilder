import assert from "node:assert/strict";
import test from "node:test";
import { createCompareViewActions } from "../../src/app/compare_view_candidate.js";
import { createCompareCommands } from "../../src/app/remote_compare_commands.js";

function entry(modules) {
  const source = { modules, document: {} }, messages = [], applied = [], requested = [];
  const elements = { leftModuleSelect: {}, rightModuleSelect: {} };
  const controller = createCompareViewActions({
    elements, readModule: () => source.modules[0], readCompareSource: () => source,
    readCompare: () => ({ active: false }), setStatus: value => messages.push(value),
    renderCompareModuleOptions() {}, runHistory: (_, run) => run(),
    readPair: (left, right) => applied.push([left.name, right.name]),
    renderCompareGraphs() {},
    async choosePeer(left, peers, signal) {
      source.pickerSignal = signal;
      requested.push({ left, peers });
      return source.choice;
    }
  });
  return { source, messages, applied, requested, automatic: controller.enterCompareView,
    enter: () => controller.enterCompareView({ interactive: true }),
    remote: createCompareCommands({ modules: () => source.modules, controls: () => elements,
      read: () => ({ active: false }), enter: controller.enterCompareView }) };
}

test("Compare suggests Add only for local input and preserves remote availability semantics", () => {
  const f = entry([{ name: "top" }]);
  f.enter();
  assert.match(f.messages[0], /File → Add design file\(s\)/);
  assert.throws(() => f.remote({ name: "compare enter" }), {
    code: "COMPARE_UNAVAILABLE", message: "Compare requires two modules"
  });
  f.automatic();
  assert.equal(f.messages[1], "Compare requires at least two modules");
  f.source.document.model = { provider: {} };
  f.enter();
  assert.doesNotMatch(f.messages[2], /Add design/);
  assert.deepEqual(f.applied, []);
});

test("a remote Enter supersedes the same-source picker before Compare commits", async () => {
  const modules = ["a", "b", "c"].map(name => ({ name, sourceFile: name + ".v" }));
  for (const failure of [false, true]) {
    const f = entry(modules);
    let complete;
    f.source.choice = new Promise((resolve, reject) => {
      complete = () => failure ? reject(new Error("obsolete picker failure")) : resolve(modules[2]);
    });
    const stale = f.enter();
    f.remote({ name: "compare enter" });
    assert.equal(f.source.pickerSignal.aborted, true);
    complete();
    await stale;
    assert.deepEqual(f.applied, [["a", "b"]]);
    assert.deepEqual(f.messages, []);
  }
});

test("ambiguous peers from added files require an explicit local choice and ignore stale or cancelled choices", async () => {
  const modules = ["old.v", "a.v", "b.v"].map(sourceFile => ({
    name: "top [" + sourceFile + "]", originalName: "top", sourceFile
  }));
  const f = entry(modules);
  await f.enter();
  assert.deepEqual(f.requested, [{ left: modules[0], peers: modules.slice(1) }]);
  assert.deepEqual(f.applied, []);
  f.source.choice = modules[2];
  const stale = f.enter();
  f.source.document = {};
  await stale;
  assert.deepEqual(f.applied, []);
  await f.enter();
  assert.deepEqual(f.applied, [["top [old.v]", "top [b.v]"]]);
  f.remote({ name: "compare enter" });
  assert.equal(f.requested.length, 3);
  assert.equal(f.applied.length, 2);
});

test("single-file designs and unique added peers still open Compare directly", async () => {
  for (const modules of [[{ name: "x" }, { name: "y" }, { name: "z" }],
    [{ name: "top", sourceFile: "a.v" }, { name: "top_v2", sourceFile: "b.v" }, { name: "helper", sourceFile: "b.v" }]]) {
    const f = entry(modules);
    await f.enter();
    assert.deepEqual(f.requested, []);
    assert.deepEqual(f.applied, [[modules[0].name, modules[1].name]]);
  }
});
