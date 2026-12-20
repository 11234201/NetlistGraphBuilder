import test from "node:test";
import assert from "node:assert/strict";
import { createModuleWorker } from "../helpers/module_worker.js";
import { createProcessLog } from "../../src/app/processLog.js";
import { areNumericOrMissingFields } from "../../src/foundation/delimited_fields.js";
import { importAigDocument } from "../../src/domains/aig/parse_runtime.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { parseBlifSource } from "../../src/domains/aig/blif_parser.js";
import { parseDotSource } from "../../src/domains/aig/dot_parser.js";
import { applyAigLevelFile } from "../../src/domains/aig/aig_level.js";
import { readAigLevelRows } from "../../src/domains/aig/aig_level_text.js";
import { isAigCiLevelText } from "../../src/domains/aig/aig_ci_level_text.js";
import { AIG_IMPORT_LIMITS } from "../../src/contracts/aig_import_limits.js";

const direct = ".model top\n.inputs a\n.outputs a\n.end";
const level = text => ({ name: "input.level", text });

test("BLIF detection skips long comment prefixes without a regular expression stack per line", () => {
  const count = 4_200_000;
  const result = importAigSource("#\n".repeat(count) + "  # source\r\n  " + direct);
  assert.equal(result.format, "blif");
  assert.equal(result.model.nodes[0].sourceRefs[0].line, count + 3);
  assert.throws(() => importAigSource("# comment\n.modelled G {}"), /DOT|digraph/);
});

test("oversized continued port lists stop at the directive and preserve Worker diagnostics", async () => {
  const text = ".model long\r\n   .inputs a \\\r\n# intervening\r\n" + "a ".repeat(AIG_IMPORT_LIMITS.objects) + "\r\n.outputs a\r\n.end";
  const name = "wide.blif";
  assert.throws(() => parseBlifSource(text, { name }), { code: "blif.object-limit" });
  const log = createProcessLog();
  const workerFactory = () => createModuleWorker(new URL("../../src/domains/aig/parse_worker.js", import.meta.url));
  await assert.rejects(importAigDocument({ name, text }, { workerFactory }), error => {
    assert.equal(error.workerPhase, "parse");
    assert.equal(error.code, "blif.object-limit");
    assert.equal(error.diagnostic.file, name);
    assert.equal(error.diagnostic.line, 2);
    assert.equal(error.diagnostic.column, 4);
    log.append({ level: "error", phase: "import", message: error.message, details: { operation: "aig.import", code: error.code, error } });
    return true;
  });
  const { details } = JSON.parse(log.toJsonLines());
  assert.equal(details.error.diagnostic.code, "blif.object-limit");
  assert.equal(details.error.workerPhase, "parse");
  assert.match(details.error.stack, /parseBlifSource/);
  assert.deepEqual(log.entries()[0].details, details);
  assert.ok(!log.toJsonLines().includes("intervening"));
});

test("long DOT strings preserve escapes, concatenation and the next physical source coordinate", () => {
  const label = "x".repeat(300_000);
  const text = 'digraph G {\n  p [label="' + label + '\\"x\\\r\ny\\\nz\\N\\\\q" + "!" ];\n  q;\n}';
  const result = parseDotSource(text);
  assert.equal(result.nodes[0].attributes.label, label + '"xyz\\N\\\\q!');
  assert.equal(result.nodes[1].line, 5);
  assert.equal(result.nodes[1].column, 3);
  assert.throws(() => parseDotSource('digraph G { x [label="' + label + "\\"), /Unterminated DOT escape/);
});

test("DOT label escapes expand once per node, skip helpers and share one character budget", () => {
  const source = [
    "digraph G {",
    'node [shape=triangle,label="in-\\N\\\\N\\n\\l\\r\\x"];',
    "p; q;",
    'helper [shape=plaintext,label="' + "\\N".repeat(8192) + '"];',
    'o [shape=invtriangle,label="out-\\N"]; o -> p [dir=back];',
    "}"
  ].join("\n");
  const result = importAigSource(source);
  assert.deepEqual(result.model.nodes.map(n => n.label), ["in-p\\N\n\n\n\\x", "in-q\\N\n\n\n\\x", "out-o"]);
  const label = "x".repeat(60_000);
  const count = Math.floor(AIG_IMPORT_LIMITS.sourceCharacters / label.length) + 1;
  const graph = ['digraph G {', 'node [shape=triangle,label="' + label + '\\N"];',
    ...Array.from({ length: count }, (_, index) => "p" + index + ";"),
    'o [shape=invtriangle,label="o"]; o -> p0 [dir=back];', "}"].join("\n");
  assert.throws(() => importAigSource(graph), error => error.code === "aig.dot-label-limit" &&
    error.diagnostic.line === count + 2 && error.diagnostic.objectId === "p" + (count - 1));
});

test("one short DOT template cannot expand a long ID past the limit or lose its original Worker error", async () => {
  const id = "n".repeat(60_000);
  const text = 'digraph G {\n  ' + id + ' [shape=triangle,label="' + "\\N".repeat(9200) +
    '"];\no [shape=invtriangle]; o -> ' + id + ' [dir=back];\n}';
  const name = "expanded.dot";
  const log = createProcessLog();
  const workerFactory = () => createModuleWorker(new URL("../../src/domains/aig/parse_worker.js", import.meta.url));
  await assert.rejects(importAigDocument({ name, text }, { workerFactory }), error => {
    assert.equal(error.name, "AigImportError");
    assert.equal(error.code, "aig.dot-label-limit");
    assert.equal(error.workerPhase, "normalize");
    assert.equal(error.diagnostic.file, name);
    assert.equal(error.diagnostic.line, 2);
    assert.equal(error.diagnostic.column, 3);
    assert.equal(error.diagnostic.objectId, id.slice(0, 150));
    log.append({ level: "error", phase: "import", message: error.message, details: { operation: "aig.import", code: error.code, error } });
    return true;
  });
  const { details } = JSON.parse(log.toJsonLines());
  assert.equal(details.error.diagnostic.code, "aig.dot-label-limit");
  assert.equal(details.error.workerPhase, "normalize");
  assert.match(details.error.stack, /decodeLabel/);
  assert.deepEqual(log.entries()[0].details, details);
  assert.ok(!log.toJsonLines().includes(id));
});

test("quoted Level fields near the source limit decode escaped quotes without exhausting the stack", () => {
  const name = "q".repeat(14_500_000);
  const text = '"' + name + '""end", 3';
  const [row] = [...readAigLevelRows(level(text))];
  assert.equal(row.point, name + '"end');
  assert.equal(row.metrics.at, 3);
  assert.throws(() => [...readAigLevelRows(level('"unfinished'))], { code: "aig.level-row" });
});

test("CI detection keeps numeric shorthand and rejects very long malformed decimal fields at their source", () => {
  const numeric = value => areNumericOrMissingFields([{ value }]);
  for (const value of ["-1", ".2", "0.", "+01.00", "-.7E-2", "+1.e3", "na", "-", ""]) assert.ok(numeric(value));
  const malformed = "1".repeat(40_000) + "x";
  for (const value of [malformed, ".", ".e2", "2.1.3", "-12e"]) assert.ok(!numeric(value));
  assert.equal(isAigCiLevelText("ci 3"), false);
  assert.equal(isAigCiLevelText("ci " + malformed), true);
  assert.equal(isAigCiLevelText("a " + malformed), false);
  const base = importAigSource(direct);
  for (const [text, code, column] of [["a " + malformed, "aig.level-value", 3], ["a,".repeat(200_000) + "3", "aig.level-row", 11]]) {
    assert.throws(() => applyAigLevelFile(base, level(text)), error =>
      error.code === code && error.diagnostic.column === column && error.diagnostic.file === "input.level");
  }
  assert.equal(base.model.nodes[0].level, 0);
});

test("many folded aliases preserve phase and mappings but only the direct PI can receive a shorthand seed", () => {
  const aliases = Array.from({ length: 3000 }, (_, i) =>
    "# v" + i + " map/" + i + "\n.names a v" + i + "\n" + (i % 2) + " 1");
  const source = ["# a direct", ".model top", ".inputs a", ".outputs v2999", ...aliases, ".end"].join("\n");
  const imported = importAigSource(source);
  const pi = imported.model.nodes.find(n => n.kind === "pi");
  assert.equal(pi.sourceRefs.length, 3001);
  assert.equal(pi.nameMappings.length, 3001);
  assert.equal(pi.primaryNameMapping.name, "direct");
  assert.equal(pi.nameMappings.find(r => r.name === "map/2998").inverted, true);
  assert.equal(pi.nameMappings.find(r => r.name === "map/2999").inverted, false);
  const bind = text => applyAigLevelFile(imported, level(text)).model.nodes.find(n => n.kind === "pi");
  assert.equal(bind("direct 4").level, 4);
  assert.throws(() => bind("map/2998 5"), { code: "aig.level-unknown-point" });
  assert.throws(() => bind("ci,newCiLv\nv2998,5"), { code: "aig.level-unknown-point" });
  const reported = bind("point at_level\nmap/2998 5");
  assert.equal(reported.level, 0);
  assert.equal(reported.levelReport.at, 5);
  assert.equal(pi.level, 0);
  assert.ok(Object.isFrozen(pi.nameMappings));
});
