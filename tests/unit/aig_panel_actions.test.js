import test from "node:test";
import assert from "node:assert/strict";
import { createAigPanelActions } from "../../src/app/aig_panel_actions.js";
import { createAigInspectionCommands } from "../../src/app/aig_inspection_commands.js";
import { createDomainWorkspaceDiagnostics } from "../../src/app/domain_workspace_diagnostics.js";
import { defaultPanels, normalizePanels, resetAigInspectorPages } from "../../src/app/aig_panel_state.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { createAigQuery } from "../../src/domains/aig/aig_query.js";
import { renderAigInspector } from "../../src/ui/aig_panels.js";

test("AIG Connections, CI fields and Source keep separate pages across clicks, ui page and restore", async () => {
  const outputs = Array.from({ length: 205 }, (_, i) => "y" + i);
  const source = [".model pages", ".inputs signal", ".outputs " + outputs.join(" "),
    ...outputs.flatMap(name => [".names signal " + name, "1 1"]), ".end"].join("\n");
  const text = "ci,newCiLv," + outputs.join(",") + "\nsignal,005," + outputs.join(",");
  const document = importAigSource(source, { name: "pages.blif", levelFile: { name: "fields.csv", text } });
  const workspace = { document, query: createAigQuery(document.model, document.analysis) };
  const selectedId = document.model.nodes.find(node => node.kind === "pi").id;
  let panels = defaultPanels();
  const read = () => workspace, readPanels = () => panels;
  const panelEvent = createAigPanelActions({ readWorkspace: read, readPanels, structureAction: () => false,
    renderPanels() {}, persist() {} });
  const command = createAigInspectionCommands({ read, readPanels, panelEvent });
  function show(tab, page) {
    panelEvent({ aigInspectorTab: tab });
    const html = renderAigInspector(workspace, { selectedId, ...panels.inspector });
    assert.match(html, new RegExp(`data-current-page="${page}" data-page-count="3"`), tab);
    return html;
  }
  show("connections", 1);
  panelEvent({ aigPageTarget: "inspector", aigPage: "1" });
  assert.match(show("analysis", 1), /data-aig-ci-toggle aria-expanded="false"/);
  const result = await command({ name: "ui page", args: ["inspector", "3"], opts: {} });
  assert.deepEqual(result, { list: "inspector", page: 3 });
  assert.match(show("analysis", 3), /data-aig-ci-toggle aria-expanded="true"/);
  show("source", 1);
  show("connections", 2);
  panels = normalizePanels(JSON.parse(JSON.stringify(panels)));
  show("source", 1);
  assert.match(show("analysis", 3), /data-aig-ci-field="206" aria-label="Copy original value for y204"/);
  show("connections", 2);
  panels = normalizePanels(panels, { resetCi: true });
  assert.match(show("analysis", 1), /data-aig-ci-toggle aria-expanded="false"/);
  show("connections", 2);
  panels.inspector = resetAigInspectorPages(panels.inspector);
  show("connections", 1);
  assert.match(show("analysis", 1), /data-aig-ci-toggle aria-expanded="false"/);
});

test("legacy inspector.page restores only the active tab and invalid saved pages are discarded", () => {
  const { inspector } = normalizePanels({ inspector: { tab: "source", page: 2,
    otherPages: { analysis: -2, connections: 0.1, another: 42, source: 77 } } });
  assert.deepEqual(inspector, { tab: "source", page: 2 });
  assert.deepEqual(normalizePanels({ inspector: { tab: "constructor", page: -1 } }).inspector,
    defaultPanels().inspector);
  const legacy = { inspector: { tab: "analysis", page: 2 } };
  assert.equal(normalizePanels(legacy).inspector.ciExpanded, true);
  assert.deepEqual(normalizePanels(legacy, { resetCi: true }).inspector, { tab: "analysis", page: 0 });
});

function clipboardHarness(writeText) {
  const messages = [], warnings = [];
  let workspace = { document: { documentId: "ci", domainId: "aig", sourceRevision: 7 },
    sessionId: "session", analysisScopeLabel: "whole", analysisModel: { nodes: [], edges: [] } };
  const readWorkspace = () => workspace, setStatus = message => messages.push(message);
  const diagnostics = createDomainWorkspaceDiagnostics({ readWorkspace, readSession: () => ({}), setStatus,
    logProcess(...args) { warnings.push(args); throw new Error("Broken log sink"); } });
  const event = createAigPanelActions({ readWorkspace, readPanels: defaultPanels, readClipboard: () => ({ writeText }),
    structureAction: () => false, selectedId: () => "pi:3", setStatus, diagnostics });
  return { event, warnings, messages, replace() { workspace = { ...workspace, sessionId: "next" }; } };
}

test("CI copy preserves whitespace and empty strings, and reports blocked clipboard access without logging raw fields", async () => {
  const copied = [], failure = new Error("Clipboard denied", { cause: new Error("Blocked") });
  const f = clipboardHarness(value => {
    if (value === "sensitive") throw failure;
    copied.push(value);
  });
  for (const value of [" A  B ", "", "sensitive"]) await f.event({ aigCopy: value, aigCiField: "0" });
  assert.deepEqual(copied, [" A  B ", ""]);
  assert.match(f.messages[0], /CI field value copied/);
  assert.match(f.messages.at(-1), /original field value/);
  assert.equal(f.warnings.length, 1);
  const [level, scope, , details] = f.warnings[0];
  assert.equal(level, "warning");
  assert.equal(scope, "export");
  assert.equal(details.error, failure);
  assert.equal(details.operation, "aig.ci.copy");
  assert.equal(details.code, "aig.ci.copy.failed");
  assert.equal(details.documentRevision, 7);
  assert.equal(details.objectId, "pi:3");
  assert.equal(details.fieldIndex, 0);
  assert.doesNotMatch(JSON.stringify(details), /sensitive/);
});

test("superseded clipboard responses cannot report against a later copy or workspace", async () => {
  let reject;
  const f = clipboardHarness(text => text === "old" ? new Promise((_, fail) => { reject = fail; }) : undefined);
  const old = f.event({ aigCopy: "old", aigCiField: "1" });
  await f.event({ aigCopy: "source-id" });
  reject(new Error("Old request denied"));
  await old;
  const stale = f.event({ aigCopy: "old", aigCiField: "1" });
  f.replace();
  reject(new Error("Expired document"));
  await stale;
  assert.deepEqual(f.messages, ["Full name or source ID copied."]);
  assert.deepEqual(f.warnings, []);
});
