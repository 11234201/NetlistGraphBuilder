import test from "node:test";
import assert from "node:assert/strict";
import { createMappingComparePanel, MAPPING_IMPORT_MAX_BYTES } from "../../src/ui/mapping_compare_panel.js";
import { normalizeCellMapping } from "../../src/contracts/provider_snapshot.js";
import { createProcessLog } from "../../src/app/processLog.js";

function fixture() {
  class Element {
    constructor(tag, document) { this.tagName = tag; this.ownerDocument = document; this.children = []; this.attributes = new Map(); this.listeners = new Map(); this._text = ""; }
    set textContent(value) { this._text = String(value); this.replaceChildren(); }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(""); }
    set innerHTML(_) { assert.fail("Mapping UI must use text nodes"); }
    setAttribute(key, value) { this.attributes.set(key, String(value)); }
    getAttribute(key) { return this.attributes.get(key); }
    removeAttribute(key) { this.attributes.delete(key); }
    append(...children) { for (const child of children) { this.children.push(child); child.parentElement = this; } }
    insertBefore(child, before) {
      child.parentElement = this;
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
    }
    closest(selector) { return this.attributes.has(selector.slice(1, -1)) ? this : this.parentElement?.closest(selector); }
    replaceChildren(...children) { for (const child of this.children) child.parentElement = null; this.children = []; this.append(...children); }
    addEventListener(type, callback) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(callback); }
    removeEventListener(type, callback) { this.listeners.get(type)?.delete(callback); }
    remove() { this.removed = true; if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this); this.parentElement = null; }
    async emit(type) {
      const actions = [];
      for (let node = this; node; node = node.parentElement) {
        for (const callback of node.listeners.get(type) || []) actions.push(callback({ target: this }));
      }
      await Promise.all(actions);
    }
    async click() { if (!this.disabled) await this.emit("click"); }
  }
  const document = { createElement: tag => new Element(tag, document) };
  return document.createElement("div");
}
function all(root, predicate) { return [...(predicate(root) ? [root] : []), ...root.children.flatMap(child => all(child, predicate))]; }
const attribute = (root, key, value) => all(root, node => node.attributes.has(key) && (value === undefined || node.getAttribute(key) === value));
const read = (root, key) => attribute(root, key)[0];
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const ref = canonicalId => ({ canonicalId });
function mapping() {
  return { source: "provider", groups: [
    { id: "new", change: "added", from: [], to: [ref("fresh")] },
    { id: "gone", change: "removed", from: [ref("old")], to: [] },
    { id: "swap", change: "replaced", from: [ref("swap")], to: [ref("swap")] },
    { id: "wire", change: "rewired", from: [ref("wire")], to: [ref("wire")] },
    { id: '<img src=x onerror="bad()">', change: "restructured", from: [ref("a"), ref("b")], to: [ref("c"), ref("d"), ref("e")] }
  ] };
}
function file(text, extra = {}) {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  return { name: "mapping.json", size: bytes.byteLength, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), ...extra };
}
async function select(input, value) { input.files = value ? [value] : []; await input.emit("change"); }

test("mapping panel renders all five change classes, safe source/pair labels and one N:M action per group", async () => {
  const parent = fixture(), focused = [], model = mapping(), before = JSON.stringify(model);
  const panel = createMappingComparePanel({ parent, onFocus: id => focused.push(id) });
  assert.equal(panel.element.hidden, true);
  panel.render({ mapping: model, pairLabel: '<script>rev 1 → rev 2</script>' });
  assert.equal(panel.toggle.hidden, false); await panel.toggle.click();
  assert.equal(panel.element.hidden, false); assert.equal(read(panel.element, "data-mapping-pair").textContent, '<script>rev 1 → rev 2</script>');
  assert.match(read(panel.element, "data-mapping-source").textContent, /Provider Mapping.*非形式化等价证明/);
  assert.equal(attribute(panel.element, "data-mapping-kind").length, 5);
  const buttons = attribute(panel.element, "data-mapping-group"); assert.equal(buttons.length, 5);
  const many = buttons.at(-1); assert.equal(many.getAttribute("data-mapping-from-count"), "2"); assert.equal(many.getAttribute("data-mapping-to-count"), "3");
  assert.match(many.textContent, /2 → 3 cells/); await many.click(); assert.deepEqual(focused, [model.groups.at(-1).id]);
  assert.equal(JSON.stringify(model), before); panel.dispose();
});

test("JSON Mapping provenance and heuristic fallback remain explicit and never imply equivalence", () => {
  const panel = createMappingComparePanel({ parent: fixture() });
  for (const [source, origin, expected] of [["mixed", "json", "JSON Mapping + Structural heuristics"],
    ["provider", "json", "JSON Mapping"], ["heuristic", undefined, "Structural heuristics"],
    ["heuristic", "json", "JSON Mapping unavailable; Structural heuristics"], [undefined, undefined, "Structural heuristics"]]) {
    panel.render({ mapping: { ...mapping(), source, origin } });
    const text = read(panel.element, "data-mapping-source").textContent;
    assert.ok(text.includes(expected)); assert.ok(text.includes("非形式化等价证明"));
  }
  panel.dispose();
});

test("Slack delta requires an explicitly comparable complete context and finite metrics", () => {
  const panel = createMappingComparePanel({ parent: fixture() }), value = { comparable: true, corner: "slow", mode: "functional", unit: "ns", left: -0.12, right: 0.04, delta: 0.16 };
  panel.render({ mapping: mapping(), slackComparison: value }); const slack = read(panel.element, "data-mapping-slack");
  assert.match(slack.textContent, /slow \/ functional.*A -0.12 ns.*B 0.04 ns.*Δ \+0.16 ns/);
  assert.equal(slack.getAttribute("data-slack-delta"), "0.16");
  for (const invalid of [{ ...value, comparable: false, reason: "Different corner" }, { ...value, unit: "ps" },
    { ...value, corner: undefined }, { ...value, right: undefined }, { ...value, delta: Infinity }, undefined]) {
    panel.render({ mapping: mapping(), slackComparison: invalid }); assert.doesNotMatch(slack.textContent, /Δ/);
    assert.match(slack.textContent, /unavailable/); assert.equal(slack.getAttribute("data-slack-delta"), undefined);
  }
  panel.dispose();
});

// Exercise the panel adapter independently from browser measurements.
function listHarness() {
  const active = new Map();
  function mountList(host, options) {
    const kind = options.scrollRoot.getAttribute("data-mapping-kind");
    active.set(kind, options);
    host.append(options.renderRow(options.state.index || 0));
    return { destroy: () => active.delete(kind) };
  }
  return { mountList, active };
}

test("all five mapping windows keep canonical callbacks and filter every member of N:M groups", async () => {
  const calls = [], { active, mountList } = listHarness(), base = mapping();
  const model = { groups: base.groups.flatMap(group => Array.from({ length: 51 }, (_, i) =>
    ({ ...group, id: group.change + "/" + i }))) };
  const panel = createMappingComparePanel({ parent: fixture(), onFocus: id => calls.push(id), mountList });
  panel.render({ mapping: model });
  assert.equal(active.size, 0);
  await panel.toggle.click();
  assert.equal(active.size, 5);
  assert.equal(attribute(panel.element, "data-mapping-group").length, 5);
  assert.equal(attribute(panel.element, "data-mapping-page").length, 0);
  for (const [kind, list] of active) {
    assert.equal(list.count, 51);
    assert.equal(list.keyAt(50), kind + "/50");
    assert.equal(list.findKey(kind + "/49"), 49);
    if (kind === "restructured") assert.match(list.textAt(50), /a.*b.*c.*d.*e/);
    const row = list.renderRow(50);
    list.scrollRoot.append(row);
    await row.children[0].children[0].click();
  }
  assert.deepEqual(calls, [...active.keys()].map(kind => kind + "/50"));
  assert.equal(model.groups.length, 255);
  panel.dispose();
  assert.equal(active.size, 0);
});

test("mapping filters, category visibility and group anchors are scoped to one pair", async () => {
  const parent = fixture(), shell = parent.ownerDocument.createElement("main");
  parent.closest = () => shell;
  const { active, mountList } = listHarness();
  const focused = [], panel = createMappingComparePanel({ parent, onFocus: id => focused.push(id), mountList });
  const model = mapping();
  for (let i = 0; i < 50; i++) model.groups.push({ id: "another-" + i, change: "added" });
  const info = { mapping: model, direction: "A 2 → B 1", pairLabel: "chip" };
  panel.render(info);
  assert.equal(panel.element.parentElement, shell);
  assert.equal(panel.element.hidden, true); assert.match(parent.textContent, /A 2 → B 1/);
  await panel.toggle.click(); assert.equal(panel.toggle.getAttribute("aria-expanded"), "true");
  const filter = read(panel.element, "data-mapping-filter");
  const list = active.get("added");
  Object.assign(list.state, { query: "another", index: 50, key: "another-49" });
  filter.value = "added"; await filter.emit("change");
  assert.equal(attribute(panel.element, "data-mapping-kind").length, 1);
  panel.render(structuredClone(info));
  assert.equal(active.get("added"), list, "no rebuild when analysis is equivalent");
  await panel.toggle.click(); await panel.toggle.click();
  assert.equal(active.get("added").state.query, "another");
  assert.equal(attribute(panel.element, "data-mapping-group")[0].getAttribute("data-mapping-group"), "another-49");
  assert.deepEqual(focused, []);
  panel.render({ mapping: model, direction: "A 1 → B 2", pairLabel: "chip" });
  assert.equal(attribute(panel.element, "data-mapping-kind").length, 5);
  assert.deepEqual(active.get("added").state, {});
  assert.match(parent.textContent, /A 1 → B 2/);
  panel.render({}); assert.equal(panel.toggle.hidden, true); assert.equal(panel.element.hidden, true);
  panel.dispose(); assert.deepEqual(shell.children, []);
});

test("mapping list failures retain the original exception and pair context without serialising the mapping", async () => {
  const { active, mountList } = listHarness(), model = mapping(), logs = [];
  model.groups.push({ id: "another", change: "added", to: [ref("private")] });
  const error = new Error("row unavailable", { cause: new Error("missing label") });
  const panel = createMappingComparePanel({ parent: fixture(), mountList,
    onFailure: (original, details) => { logs.push({ original, details }); throw new Error("sink failed"); } });
  panel.render({ mapping: { ...model, from: { designId: "chip", sourceRevision: 1 }, to: { sourceRevision: 2 } } });
  await panel.toggle.click();
  const list = active.get("added");
  list.onError({ error, start: 0, end: 2 });
  list.onError({ error: new DOMException("cancelled", "AbortError") });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].original, error);
  assert.deepEqual(logs[0].details, { operation: "compare.mapping.list", code: "compare.mapping.list-failed",
    designId: "chip", fromRevision: 1, toRevision: 2, change: "added", groupId: "new", start: 0, end: 2,
    retainedPreviousMapping: true });
  assert.equal(active.get("added"), list);
  panel.dispose();
});

test("mapping file import owns only bounded fatal UTF-8 decoding; selection cancellation is quiet", async () => {
  const texts = [], logs = [], panel = createMappingComparePanel({ parent: fixture(), onImport: text => texts.push(text), onFailure: (...args) => logs.push(args) });
  panel.render({ mapping: mapping() }); const input = read(panel.element, "data-mapping-import");
  await select(input); assert.deepEqual(texts, []); assert.deepEqual(logs, []);
  await select(input, file("{ not validated by UI }")); assert.deepEqual(texts, ["{ not validated by UI }"]);
  await select(input, file("", { arrayBuffer: async () => { throw Object.assign(new Error("cancelled"), { name: "AbortError" }); } }));
  assert.equal(input.disabled, false); assert.equal(read(panel.element, "data-mapping-status").textContent, ""); assert.deepEqual(logs, []); panel.dispose();
});

test("declared and actual byte limits reject before decoding; UTF-8 failure preserves its original cause and bounded metadata", async () => {
  const errors = [], imported = [], panel = createMappingComparePanel({ parent: fixture(), onImport: text => imported.push(text), onFailure: (error, details) => errors.push({ error, details }) });
  panel.render({ mapping: mapping() }); const input = read(panel.element, "data-mapping-import"); let reads = 0;
  await select(input, file("", { size: MAPPING_IMPORT_MAX_BYTES + 1, arrayBuffer: async () => { reads++; return new ArrayBuffer(0); } }));
  assert.equal(reads, 0); assert.equal(errors[0].details.code, "compare.mapping-file-too-large");
  await select(input, file("", { arrayBuffer: async () => ({ byteLength: MAPPING_IMPORT_MAX_BYTES + 1 }) }));
  assert.equal(errors[1].details.code, "compare.mapping-file-too-large");
  await select(input, file(new Uint8Array([0xc3, 0x28]), { name: "x".repeat(400) }));
  const last = errors.at(-1); assert.equal(last.details.code, "compare.mapping-file-invalid-utf8"); assert.ok(last.error.cause instanceof TypeError);
  assert.equal(last.details.fileName.length, 256); assert.equal(last.details.fileSize, 2);
  assert.equal(last.details.operation, "compare.mapping.import"); assert.equal(last.details.retainedPreviousMapping, true); assert.deepEqual(imported, []);
  assert.ok(last.error.stack); assert.deepEqual(Object.keys(last.details).sort(), ["code", "fileName", "fileSize", "operation", "retainedPreviousMapping"]); panel.dispose();
});

test("read/application failures retain original errors and safe JSONL without file bodies", async () => {
  const entries = [], log = createProcessLog(), original = new Error("local file read failed", { cause: new Error("filesystem unavailable") });
  const panel = createMappingComparePanel({ parent: fixture(), onImport: text => normalizeCellMapping(text), onFailure(error, details) {
    entries.push({ error, details }); log.append({ level: "error", phase: "compare", message: "Mapping import failed", details: { ...details, error } });
  } }); panel.render({ mapping: mapping() }); const input = read(panel.element, "data-mapping-import");
  await select(input, file("", { arrayBuffer: async () => { throw original; } })); assert.equal(entries[0].error, original);
  await select(input, file('{"PRIVATE_MAPPING_SENTINEL": invalid'));
  assert.ok(entries[1].error.cause instanceof SyntaxError); const jsonl = log.toJsonLines();
  assert.match(jsonl, /filesystem unavailable/); assert.match(jsonl, /SyntaxError/); assert.ok(!jsonl.includes("PRIVATE_MAPPING_SENTINEL")); panel.dispose();
});

test("new render/dispose invalidate late reads and rejections; sink failures do not become unhandled UI errors", async () => {
  for (const stop of [panel => panel.render({ pairLabel: "new pair" }), panel => panel.dispose()]) {
    const late = deferred(), imported = [], errors = [], panel = createMappingComparePanel({ parent: fixture(), onImport: text => imported.push(text), onFailure: (...args) => errors.push(args) });
    panel.render({ mapping: mapping(), pairLabel: "old pair" }); const input = read(panel.element, "data-mapping-import");
    const pending = select(input, file("", { arrayBuffer: () => late.promise })); stop(panel); late.resolve(new TextEncoder().encode("old mapping").buffer); await pending;
    assert.deepEqual(imported, []); assert.deepEqual(errors, []); panel.dispose();
  }
  const late = deferred(), errors = [], panel = createMappingComparePanel({ parent: fixture(), onFocus: () => late.promise, onFailure: (...args) => errors.push(args) });
  panel.render({ mapping: mapping() }); await panel.toggle.click();
  const pending = attribute(panel.element, "data-mapping-group")[0].click();
  panel.render({ pairLabel: "new pair" }); late.reject(new Error("old focus failed")); await pending; assert.deepEqual(errors, []); panel.dispose();
  const original = new Error("focus failed"), calls = [], sink = createMappingComparePanel({ parent: fixture(), onFocus: () => { throw original; },
    onFailure: (error, details) => { calls.push({ error, details }); throw new Error("sink failed"); } });
  sink.render({ mapping: mapping() }); await sink.toggle.click();
  await attribute(sink.element, "data-mapping-group")[0].click();
  assert.equal(calls[0].error, original); assert.equal(calls[0].details.operation, "compare.mapping.focus"); sink.dispose();
});

test("disposing only owned nodes/listeners prevents retained buttons and late render from scheduling work", async () => {
  const parent = fixture(), sibling = parent.ownerDocument.createElement("aside"); parent.append(sibling);
  let calls = 0; const panel = createMappingComparePanel({ parent, onFocus: () => calls++, onImport: () => calls++ }); panel.render({ mapping: mapping() });
  await panel.toggle.click();
  const button = attribute(panel.element, "data-mapping-group")[0], input = read(panel.element, "data-mapping-import");
  panel.dispose(); panel.dispose(); panel.render({ mapping: mapping() }); await button.click(); await select(input, file("{}"));
  assert.equal(calls, 0); assert.deepEqual(parent.children, [sibling]); assert.ok(!button.listeners.get("click")?.size); assert.equal(input.listeners.get("change").size, 0);
  assert.throws(() => createMappingComparePanel({ parent: null }), TypeError);
});

test("hostile failure metadata getters cannot replace the original asynchronous error", async () => {
  const original = Object.create(null), errors = [];
  for (const field of ["name", "code"]) Object.defineProperty(original, field, { get() { throw new Error("metadata getter failed"); } });
  const panel = createMappingComparePanel({ parent: fixture(), onFocus: async () => { throw original; },
    onImport: async () => { throw original; }, onFailure: (error, details) => errors.push({ error, details }) });
  panel.render({ mapping: mapping() }); await panel.toggle.click();
  await attribute(panel.element, "data-mapping-group")[0].click();
  await select(read(panel.element, "data-mapping-import"), file("{}"));
  assert.equal(errors.length, 2); assert.ok(errors.every(row => row.error === original));
  assert.deepEqual(errors.map(row => row.details.code), ["compare.mapping.focus-failed", "compare.mapping.import-failed"]); panel.dispose();
});

test("ordinary Compare hides and clears mapping controls and invalidates pending file reads", async () => {
  const late = deferred(), imported = [], focused = [], panel = createMappingComparePanel({ parent: fixture(),
    onImport: text => imported.push(text), onFocus: id => focused.push(id) });
  panel.render({ mapping: mapping() });
  await panel.toggle.click();
  const input = read(panel.element, "data-mapping-import"), button = attribute(panel.element, "data-mapping-group")[0];
  const pending = select(input, file("", { arrayBuffer: () => late.promise }));
  panel.render({}); late.resolve(new TextEncoder().encode("old mapping").buffer); await pending; await button.click();
  assert.equal(panel.element.hidden, true); assert.equal(input.disabled, true);
  assert.equal(attribute(panel.element, "data-mapping-group").length, 0); assert.deepEqual(imported, []); assert.deepEqual(focused, []);
  assert.equal(read(panel.element, "data-mapping-source").textContent, ""); panel.dispose();
});
