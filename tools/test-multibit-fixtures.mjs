import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

// Offline product gate. Each fixture/mode/provider owns a bounded process;
// neither a provider fallback nor a successful child exit can hide bad metrics.
// Focused: node tools/test-multibit-fixtures.mjs --cases=01,06 --report=dc_runs/fixtures.json
const tool = fileURLToPath(import.meta.url);
const modes = ["bus", "bits"], providers = ["native-layered", "elk-layered"];
const ids = Array.from({ length: 10 }, (_, index) => String(index + 1).padStart(2, "0"));
const outputLimit = 2 * 1024 * 1024;

try {
  if (process.argv[2] === "--worker") await verifyFixture(...process.argv.slice(3));
  else await runMatrix(process.argv.slice(2));
} catch (error) {
  console.error(JSON.stringify({ operation: "multibit-fixtures.verify", passed: false, error: errorDetails(error) }));
  process.exitCode = 1;
}

async function runMatrix(args) {
  if (args.includes("--help")) {
    console.log("node tools/test-multibit-fixtures.mjs [--root=checkout] [--cases=01,06] [--timeout-ms=45000] [--report=file.json]");
    return;
  }
  assert.ok(args.every(arg => /^--(?:root|cases|timeout-ms|report)=.+$/.test(arg)), "Unknown or empty argument; use --help");
  const option = name => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const root = resolve(option("root") || join(dirname(tool), ".."));
  const selected = option("cases")?.split(",") || ids;
  assert.ok(selected.length && new Set(selected).size === selected.length && selected.every(id => ids.includes(id)), "Cases must be unique IDs 01..10");
  const timeoutMs = Number(option("timeout-ms") || process.env.MULTIBIT_CASE_TIMEOUT_MS || 45_000);
  assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2 ** 31 - 1, "Invalid child timeout");
  const directory = join(root, "tests/fixtures/multibit"), entries = await readdir(directory);
  const fixtures = selected.map(id => {
    const matches = entries.filter(name => name.startsWith(id + "_") && name.endsWith(".v"));
    assert.equal(matches.length, 1, `Expected exactly one original fixture ${id}`);
    return join(directory, matches[0]);
  });
  console.log(`multibit configuration: fixtures=${fixtures.length}, modes=${modes.join(",")}, providers=${providers.join(",")}, timeoutMs=${timeoutMs}, strict=true, noCollapse=true`);
  const results = [];
  for (const fixture of fixtures) for (const mode of modes) for (const provider of providers) {
    const execution = await runWorker(root, fixture, mode, provider, timeoutMs);
    let metrics = null;
    try { metrics = JSON.parse(execution.stdout); } catch { /* Bad JSON fails the gate. */ }
    const passed = execution.code === 0 && !execution.timedOut && !execution.outputLimited && metrics?.passed === true;
    const result = { fixture: basename(fixture), mode, provider, passed, ...execution, metrics };
    delete result.stdout;
    results.push(result);
    console.log(`${passed ? "PASS" : "FAIL"} ${result.fixture} mode=${mode} provider=${provider} ${execution.elapsedMs}ms`);
    if (!passed) console.error(JSON.stringify(result));
  }
  const summary = { root, fixtures: fixtures.length, completeFixtureSet: fixtures.length === 10, cases: results.length,
    moduleProfiles: results.reduce((sum, row) => sum + (row.metrics?.modules?.length || 0), 0),
    passed: results.filter(row => row.passed).length, failed: results.filter(row => !row.passed).length, timeoutMs };
  if (option("report")) {
    const report = resolve(option("report"));
    await mkdir(dirname(report), { recursive: true });
    await writeFile(report, JSON.stringify({ summary, results }, null, 2) + "\n");
  }
  console.log(JSON.stringify(summary));
  process.exitCode = summary.failed ? 1 : 0;
}

function runWorker(root, fixture, mode, provider, timeoutMs) {
  return new Promise(done => {
    const started = Date.now(), child = spawn(process.execPath, [tool, "--worker", root, fixture, mode, provider],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "", timedOut = false, outputLimited = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.stdout.on("data", chunk => {
      if (stdout.length + chunk.length > outputLimit) { outputLimited = true; child.kill("SIGKILL"); }
      else stdout += chunk;
    });
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-16_384); });
    child.once("error", error => {
      clearTimeout(timer);
      done({ code: null, timedOut, outputLimited, elapsedMs: Date.now() - started, stdout, stderr, error: errorDetails(error) });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      done({ code, signal, timedOut, outputLimited, elapsedMs: Date.now() - started, stdout, ...(stderr ? { stderr } : {}) });
    });
  });
}

async function verifyFixture(root, fixture, mode, providerId) {
  assert.ok(modes.includes(mode) && providers.includes(providerId), "Invalid worker scope");
  const load = path => import(pathToFileURL(join(root, path)).href);
  const [{ parseVerilog }, { buildModuleWorkspace }, { getProductLayoutProvider }, { validateLayoutGraph },
    { renderSvgScene }, { createModuleConnectionResolver }, { createSignalIntervalIndex }] = await Promise.all([
    load("src/parser/verilogParser.js"), load("src/app/moduleWorkspace.js"), load("tools/layout_product_graph.mjs"),
    load("src/layout/layoutValidator.js"), load("src/render/svg_scene_renderer.js"),
    load("src/netlist/connection_resolver.js"), load("src/netlist/signal_interval_index.js")
  ]);
  const source = await readFile(fixture, "utf8"), design = parseVerilog(source), before = structuredClone(design);
  const fixtureId = basename(fixture).slice(0, 2), modules = [];
  const profiles = fixtureId === "06" ? ["default", "equal-width"] : [fixtureId === "05" ? "logical-constants" : "default"];
  const equalAdder = { id: "acceptance.add.equal.v1", source: "acceptance-profile", ports: [
    { name: "A", role: "data", direction: "input" }, { name: "B", role: "data", direction: "input" },
    { name: "Y", role: "result", direction: "output" }
  ], checks: [{ kind: "equal", pins: ["A", "B", "Y"] }] };
  let defaultEdges;
  for (const profile of profiles) for (const module of design.modules) {
    const started = performance.now();
    try {
      const provider = await getProductLayoutProvider(providerId);
      const strictProvider = { id: provider.id, label: provider.label, measurementContract: provider.measurementContract,
        layoutMeasured: (measured, options) => provider.layoutMeasured(measured, { ...options, strictRouting: true }) };
      const cellConfig = { kind: "netlist-cell-config", version: 1, cells: {},
        ...(profile === "equal-width" ? { operatorProfiles: { namespaces: ["OP_"], definitions: { OP_ADD: equalAdder } } }
          : profile === "logical-constants" ? { operatorProfiles: { logicalConstants: true } } : {}) };
      const workspace = await buildModuleWorkspace({ module, moduleLibrary: design.modules, layoutProvider: strictProvider,
        cellConfig, viewMode: "whole", presentationPolicy: { gateSymbolMode: "conventional", connectionMode: mode }, useFanoutHubs: false });
      const graph = workspace.graph, full = workspace.fullGraph;
      const violations = validateLayoutGraph(graph, { checkObstacles: true, checkOverlaps: true, checkBounds: true, maxViolations: 256 });
      assert.equal(graph.layoutProvider, providerId, "The requested provider must actually run");
      assert.equal(graph.layoutStatus, "routed");
      assert.ok(graph.edges.every(edge => edge.points?.length >= 2), "Incomplete edge routing");
      assert.deepEqual(violations, [], "Strict geometry violations");
      assert.equal(graph.validationMetrics?.total, 0);
      assert.ok(renderSvgScene(workspace.scene).endsWith("</svg>"), "Incomplete Scene export");
      const facts = verifySemantics(fixtureId, module, full, profile, createModuleConnectionResolver, createSignalIntervalIndex);
      if (fixtureId === "06") {
        const edges = full.edges.map(({ source, sourcePin, target, targetPin, net }) => [source, sourcePin, target, targetPin, net]).sort(compareJson);
        if (profile === "default") defaultEdges = edges;
        else assert.deepEqual(edges, defaultEdges, "Changing the ADD profile must retain reliable connections");
      }
      if (fixtureId === "09") assert.ok(graph.nodes.length <= 8 && graph.edges.length <= 8, "Huge bus expanded beyond the fixture budget");
      modules.push({ module: module.name, profile, passed: true, nodes: graph.nodes.length, edges: graph.edges.length, violations: 0,
        layoutStatus: graph.layoutStatus, actualProvider: graph.layoutProvider, facts,
        diagnosticCodes: [...new Set((full.diagnostics || []).map(item => item.code))].sort(), elapsedMs: Math.round(performance.now() - started) });
    } catch (error) { modules.push({ module: module.name, profile, passed: false, elapsedMs: Math.round(performance.now() - started), error: errorDetails(error) }); }
  }
  const sourceImmutable = isDeepStrictEqual(before, design);
  const passed = modules.length > 0 && modules.every(row => row.passed) && sourceImmutable;
  console.log(JSON.stringify({ fixture: basename(fixture), mode, provider: providerId,
    sourceSha256: createHash("sha256").update(source).digest("hex"), sourceImmutable,
    passed, modules }));
  process.exitCode = passed ? 0 : 1;
}

function verifySemantics(id, module, graph, profile, makeResolver, makeIndex) {
  const operators = graph.nodes.filter(node => node.operatorInfo?.origin === "expression");
  const tuples = fields => operators.map(({ operatorInfo: info }) => fields.map(field => info[field])).sort(compareJson);
  const expect = (fields, rows) => assert.deepEqual(tuples(fields), [...rows].sort(compareJson));
  const cell = name => graph.nodes.find(node => node.ref?.instance === name);
  const facts = { expressions: tuples(["family", "selfWidth", "evaluationWidth", "connectionWidth", "signed"]) };
  if (id === "01") {
    for (const name of ["u3", "u5"]) {
      const info = cell(name)?.operatorInfo;
      assert.equal(info?.family, "MUX"); assert.equal(info.interfaceStatus, "verified");
      assert.deepEqual(info.ports.map(({ actualWidth }) => actualWidth), [2, 2, 1, 2]);
    }
    const index = makeIndex(graph.signalConnections);
    for (const [signalId, driver] of [["w10", "cell:u3"], ["w12", "cell:u5"]]) for (const bit of [0, 1]) {
      const result = index.queryDrivers({ signalId, left: bit, right: bit });
      assert.equal(result.partial, false); assert.deepEqual([...new Set(result.matches.map(match => match.endpoint.nodeId))], [driver]);
    }
    facts.vectorMuxes = ["u3", "u5"];
  } else if (id === "02") expect(["family", "selfWidth", "evaluationWidth", "connectionWidth", "signed"], [
    ["ADD", 34, 35, 35, true], ["SUB", 34, 35, 35, true], ["MUL", 34, 68, 68, false], ["MUX", 35, 35, 35, false]
  ]);
  else if (id === "03") {
    expect(["family", "evaluationWidth"], [["SHL", 16], ["SHR", 16], ["LT", 1], ["GE", 1], ["EQ", 1], ["AND", 16], ["XOR", 16], ["OR", 16]]);
    const or = operators.find(node => node.operatorInfo.family === "OR"), byId = new Map(operators.map(node => [node.id, node.operatorInfo.family]));
    assert.deepEqual([...new Set(graph.edges.filter(edge => edge.target === or.id).map(edge => byId.get(edge.source)))].sort(), ["AND", "XOR"]);
  } else if (id === "04") {
    const resolver = makeResolver(module);
    facts.assignWidths = module.assigns.map(assign => resolver.getAssignSequence(assign).rhs.width);
    assert.deepEqual(facts.assignWidths, [13, 24, 4]); assert.equal(operators.length, 0);
  } else if (id === "05") {
    expect(["family", "signed", "selfWidth"], [["ADD", true, 8], ["ADD", false, 8], ["ADD", false, 9]]);
    assert.ok(graph.nodes.some(node => node.kind === "constant" && node.label === "1'b0"));
    assert.ok(!graph.nodes.some(node => node.kind === "implicit" && node.label === "LOGICAL_0"));
  } else if (id === "06") {
    assert.equal(cell("u_unknown")?.gateKind, "blackbox");
    assert.equal(graph.diagnostics.some(item => item.code === "operator-family-unknown"), profile === "equal-width");
    const info = cell("u_mismatch")?.operatorInfo;
    facts.addStatus = info?.interfaceStatus; facts.actualFormalWidths = info?.ports.map(port => [port.actualWidth, port.formalWidth]);
    assert.equal(facts.addStatus, profile === "equal-width" ? "mismatch" : "verified");
    assert.deepEqual(facts.actualFormalWidths, [[8, null], [4, null], [8, null]]);
    assert.equal(graph.diagnostics.some(item => item.code === "vector-interface-mismatch"), profile === "equal-width");
  } else if (id === "07") {
    if (module.name === "top") { assert.equal(cell("u_sub")?.gateKind, "module"); assert.equal(operators.length, 0); }
    else expect(["family", "evaluationWidth"], [["MUX", 8]]);
  } else if (id === "08") {
    assert.deepEqual(graph.nodes.filter(node => node.kind === "cell").map(node => [node.gateKind, node.operatorInfo]), [["and", undefined], ["or", undefined], ["inv", undefined]]);
  } else if (id === "09") {
    const resolver = makeResolver(module);
    assert.deepEqual(module.ports.map(port => resolver.getPortSequence(port).width), [65536, 65536]);
    assert.equal(resolver.materializedBits, 0);
    const index = makeIndex(graph.signalConnections);
    for (const bit of [0, 65535]) {
      const result = index.queryDrivers({ signalId: "y", left: bit, right: bit });
      assert.equal(result.partial, false); assert.equal(result.matches[0]?.endpoint.nodeId, "input:a");
    }
  } else if (id === "10") {
    expect(["family", "evaluationWidth", "connectionWidth"], [["MUL", 8, 8]]);
    assert.match(operators[0].operatorInfo.source.target, /\\w\[0\]/);
    assert.deepEqual(operators[0].pinEndpoints.filter(pin => pin.rawPin === "A").map(pin => pin.bitIndex), [0, 1, 2, 3, 4, 5, 6, 7]);
  }
  return facts;
}

function compareJson(left, right) { const a = JSON.stringify(left), b = JSON.stringify(right); return a < b ? -1 : a > b ? 1 : 0; }
function errorDetails(error, depth = 0) {
  return { name: String(error?.name || "Error"), message: String(error?.message ?? error).slice(0, 2048),
    ...(error?.code ? { code: error.code } : {}), ...(error?.stack ? { stack: String(error.stack).slice(0, 8192) } : {}),
    ...(depth < 2 && error?.cause ? { cause: errorDetails(error.cause, depth + 1) } : {}) };
}
