import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../src/layout/providerDefaults.js";

export const NETLIST_STAGES = Object.freeze(["proc", "coarse", "mapped"]);
export const NETLIST_STAGE_MODES = Object.freeze(["bus", "bits"]);
const NETLIST_MODES = NETLIST_STAGE_MODES;
export const FULL_STAGE_GATE = Object.freeze({ designs: 47, stageInputs: 141, profiles: 282, timeoutMs: 45000 });
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

export function validateStageManifest(manifest, { expectedDesigns = 47, knownCases } = {}) {
  assert.equal(manifest.version, 1, "Unsupported synthesis manifest");
  assert.equal(manifest.top, "tc", "Synthesis top module differs");
  assert.equal(manifest.complete, true, "Synthesis manifest is incomplete");
  assert.deepEqual(manifest.stages, NETLIST_STAGES, "Synthesis stages differ");
  assert.equal(manifest.expectedDesigns, expectedDesigns, "Design count differs");
  assert.equal(manifest.expectedCases, expectedDesigns * 3, "Stage count differs");
  assert.equal(manifest.cases.length, expectedDesigns * 3, "Missing stage entries");
  assert.ok(Array.isArray(manifest.libraries) && manifest.libraries.length === 1, "Expected exactly one mapped library");
  const library = manifest.libraries[0];
  assert.ok(typeof library.path === "string" && library.path.length, "Missing mapped library path");
  assert.match(library.sha256, /^[a-f0-9]{64}$/, "Missing mapped library identity");
  assert.ok(typeof manifest.yosysPath === "string" && manifest.yosysPath.length, "Missing Yosys executable path");
  assert.match(manifest.yosysSha256, /^[a-f0-9]{64}$/, "Missing Yosys executable identity");
  const identities = new Set(), designs = new Map(), outputs = new Set();
  for (const entry of manifest.cases) {
    assert.ok(NETLIST_STAGES.includes(entry.stage), `Unknown stage ${entry.stage}`);
    assert.match(entry.name, /^[a-zA-Z0-9_]+$/, "Invalid case identity");
    const key = `${entry.name}/${entry.stage}`;
    assert.ok(!identities.has(key), `Duplicate stage ${key}`);
    identities.add(key);
    assert.equal(entry.status, "passed", `Synthesis failed: ${key}`);
    assert.equal(entry.exitCode, 0, `Synthesis exit: ${key}`);
    assert.ok(typeof entry.source === "string" && entry.source.length, `Missing RTL path: ${key}`);
    assert.match(entry.sourceSha256, /^[a-f0-9]{64}$/, `Missing RTL identity: ${key}`);
    const identity = JSON.stringify([entry.source, entry.sourceSha256, entry.category]);
    assert.ok(!designs.has(entry.name) || designs.get(entry.name) === identity, `RTL differs between stages: ${key}`);
    designs.set(entry.name, identity);
    for (const field of ["netlist", "design"]) {
      assert.ok(typeof entry[field] === "string" && entry[field].length, `Missing ${field}: ${key}`);
      assert.match(entry[field + "Sha256"], /^[a-f0-9]{64}$/, `Missing ${field} identity: ${key}`);
      const outputPath = resolve(entry[field]);
      assert.ok(!outputs.has(outputPath), `Reused stage output: ${key}`);
      outputs.add(outputPath);
    }
  }
  assert.equal(designs.size, expectedDesigns, "Unique design count differs");
  if (knownCases) assert.deepEqual([...designs.keys()].sort(), [...knownCases].sort(), "Case IDs differ from mapped fixtures");
  return manifest.cases;
}

// Worker exit alone cannot accept stale scope, partial geometry or malformed
// counters. The worker owns correctness assertions; this boundary owns whether
// those results belong to the requested matrix profile and are complete.
export function matchesStageWorkerContext(metrics, expectedContext) {
  return ["caseName", "stage", "mode", "provider", "fileName", "moduleName", "jobId"].every(field =>
    typeof expectedContext?.[field] === "string" && expectedContext[field].length && metrics?.[field] === expectedContext[field]);
}
export function isStageWorkerSuccess(execution, metrics, expectedContext) {
  if (execution?.code !== 0 || execution.signal != null || execution.timedOut || execution.outputLimited || execution.failure ||
      metrics?.passed !== true || metrics.failure || metrics.layoutStatus !== "routed" || metrics.violations !== 0) return false;
  if (!matchesStageWorkerContext(metrics, expectedContext)) return false;
  const count = value => Number.isSafeInteger(value) && value >= 0;
  if (!count(metrics.nodes) || !count(metrics.edges)) return false;
  return ["ports", "portBits", "cells", "pins", "pinBits", "assignBits", "parameters", "physicalTerminals", "operators"]
    .every(field => count(metrics.semantics?.[field]));
}

export function parseStageOptions(args, { env = process.env } = {}) {
  assert.ok(Array.isArray(args) && args.every(arg => typeof arg === "string" &&
    (arg === "--full" || arg === "--help" || /^--(?:manifest|report|provider|cases|timeout-ms|expected-designs)=.+$/.test(arg))), "Unknown or empty argument");
  const names = args.map(arg => arg.includes("=") ? arg.slice(2, arg.indexOf("=")) : arg.slice(2));
  assert.equal(new Set(names).size, names.length, "Duplicate CLI option");
  const option = name => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const fullGate = args.includes("--full"), help = args.includes("--help");
  assert.ok(!fullGate || !help, "--full cannot use --help");
  assert.ok(!fullGate || option("cases") === undefined, "--full cannot select --cases");
  const timeoutMs = Number(option("timeout-ms") || FULL_STAGE_GATE.timeoutMs), expectedDesigns = Number(option("expected-designs") || FULL_STAGE_GATE.designs);
  assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2 ** 31 - 1, "Invalid timeout");
  assert.ok(Number.isSafeInteger(expectedDesigns) && expectedDesigns > 0, "Invalid expected design count");
  if (fullGate) {
    assert.equal(timeoutMs, FULL_STAGE_GATE.timeoutMs, "--full requires the unchanged 45000ms timeout");
    assert.equal(expectedDesigns, FULL_STAGE_GATE.designs, "--full requires exactly 47 designs");
  }
  return { fullGate, help, manifest: option("manifest"), report: option("report"), selected: option("cases")?.split(","), timeoutMs, expectedDesigns,
    providerId: option("provider") || env.NETLIST_STAGE_PROVIDER || env.MAPPED_CASE_PROVIDER || DEFAULT_LAYOUT_PROVIDER_ID };
}

function manifestError(message, fileName, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = "NETLIST_STAGE_MANIFEST_MISSING"; error.fileName = fileName;
  return error;
}
export async function resolveStageManifest({ manifest, cwd = process.cwd(), home = homedir(), env = process.env } = {}) {
  const configured = manifest !== undefined ? manifest : env.NGB_NETLIST_STAGE_MANIFEST;
  if (configured !== undefined) {
    const fileName = typeof configured === "string" && configured.length ? resolve(cwd, configured) : undefined;
    if (!fileName) throw manifestError("Configured stage manifest path is empty; set --manifest or NGB_NETLIST_STAGE_MANIFEST to an existing registered manifest", fileName);
    try { assert.ok((await stat(fileName)).isFile(), "Configured stage manifest is not a file"); }
    catch (cause) { throw manifestError(`Configured stage manifest is unavailable: ${fileName}; explicit configuration never falls back`, fileName, cause); }
    return fileName;
  }
  const paths = [resolve(cwd, "dc_runs/netlist_stages/manifest.json"), resolve(home, "my_code/netlistGraphBuilder/dc_runs/netlist_stages/manifest.json")];
  let missing;
  for (const fileName of paths) {
    try { assert.ok((await stat(fileName)).isFile(), "Registered stage manifest is not a file"); return fileName; }
    catch (cause) {
      if (cause.code !== "ENOENT") throw manifestError(`Registered stage manifest is unavailable: ${fileName}`, fileName, cause);
      missing = cause;
    }
  }
  throw manifestError(`No netlist stage data is registered. Register the asset pool once at ${paths[1]}, or set NGB_NETLIST_STAGE_MANIFEST / --manifest to its existing manifest. This gate never downloads, resynthesizes or skips missing data.`, paths[1], missing);
}

export function readStageFixtureNamesSync() {
  const root = new URL("../tests/fixtures/mapped/", import.meta.url), names = [];
  for (const category of ["datapath", "equal", "sop"]) for (const name of readdirSync(new URL(category + "/", root)))
    if (name.endsWith("_mapped.v")) names.push(name.slice(0, -9));
  return names.sort();
}
export async function readStageFixtureNames() { return readStageFixtureNamesSync(); }

// Small private manifest snapshot pins the exact bytes for every child worker;
// large RTL, netlists, JSON and library inputs remain in the registered pool.
export async function snapshotStageManifest(bytes, { reportPath }) {
  const parent = dirname(resolve(reportPath)); await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "netlist-stage-run-")), manifestPath = join(directory, "manifest.json");
  await writeFile(manifestPath, bytes, { flag: "wx" });
  return { manifestPath, manifestSha256: sha(bytes) };
}

const profileDigest = tuples => sha(JSON.stringify(tuples.map(tuple => JSON.stringify(tuple)).sort()));
export const expectedStageProfileSha256 = caseNames => profileDigest(caseNames.flatMap(name => NETLIST_STAGES.flatMap(stage => NETLIST_MODES.map(mode => [name, stage, mode]))));

export function stageMatrixEvidence(report, { knownCases, providerId = DEFAULT_LAYOUT_PROVIDER_ID } = {}) {
  assert.ok(report && typeof report === "object", "Missing stage matrix report");
  assert.ok(Array.isArray(knownCases) && knownCases.length === 47 && new Set(knownCases).size === 47, "Exactly 47 known fixtures are required");
  const caseNames = [...knownCases].sort();
  assert.ok(caseNames.every(name => typeof name === "string" && /^[a-zA-Z0-9_]+$/.test(name)), "Invalid known fixture identity");
  for (const flag of ["fullGate", "strictRouting", "fullNode", "fallbackForbidden"]) assert.equal(report[flag], true, `Missing full stage ${flag}`);
  assert.equal(report.timeoutMs, FULL_STAGE_GATE.timeoutMs, "Stage timeout differs from 45000ms");
  assert.ok(typeof report.manifestPath === "string" && report.manifestPath.length && typeof report.originalManifestPath === "string" && report.originalManifestPath.length, "Missing pinned/original manifest paths");
  assert.match(report.manifestSha256, /^[a-f0-9]{64}$/, "Invalid manifest SHA256");
  assert.ok(!report.failure, "Stage matrix contains a failure");
  const summary = report.summary;
  assert.ok(summary && typeof summary === "object", "Missing full stage summary");
  for (const [field, expected] of Object.entries({ designs: 47, stageInputs: 141, profiles: 282, passed: 282, failed: 0,
    completeFixtureSet: true, provider: providerId, fullGate: true })) assert.equal(summary[field], expected, `Invalid stage summary ${field}`);
  assert.ok(Array.isArray(report.results) && report.results.length === 282, "Missing full 282 stage profiles");
  const keys = new Set(), designs = new Set(), inputIndexes = new Map(), indexInputs = new Map(), tuples = [];
  const byStage = Object.fromEntries(NETLIST_STAGES.map(stage => [stage, { profiles: 0, failed: 0 }]));
  const byMode = Object.fromEntries(NETLIST_MODES.map(mode => [mode, { profiles: 0, failed: 0 }]));
  for (const row of report.results) {
    assert.ok(row && caseNames.includes(row.caseName) && NETLIST_STAGES.includes(row.stage) && NETLIST_MODES.includes(row.mode), "Unknown fixture/stage/mode in matrix row");
    const tuple = [row.caseName, row.stage, row.mode], key = JSON.stringify(tuple), input = JSON.stringify(tuple.slice(0, 2));
    assert.ok(!keys.has(key), `Duplicate stage profile ${key}`); keys.add(key); tuples.push(tuple); designs.add(row.caseName);
    assert.ok(Number.isSafeInteger(row.manifestIndex) && row.manifestIndex >= 0 && row.manifestIndex < 141, "Invalid manifest worker index");
    assert.ok(!inputIndexes.has(input) || inputIndexes.get(input) === row.manifestIndex, "Profile modes use different manifest inputs");
    assert.ok(!indexInputs.has(row.manifestIndex) || indexInputs.get(row.manifestIndex) === input, "Manifest index reused by another stage input");
    inputIndexes.set(input, row.manifestIndex); indexInputs.set(row.manifestIndex, input);
    assert.equal(row.provider, providerId, "Stage profile provider differs"); assert.equal(row.passed, true, "Stage profile failed"); assert.ok(!row.failure, "Stage profile contains a failure");
    assert.equal(row.execution?.signal, null, "Stage worker exited by signal or lacks exit context");
    assert.equal(row.execution?.timedOut, false, "Stage worker timed out"); assert.equal(row.execution?.outputLimited, false, "Stage worker exceeded its output limit");
    assert.ok(Number.isFinite(row.execution?.elapsedMs) && row.execution.elapsedMs >= 0 && row.execution.elapsedMs <= 45000, "Stage worker elapsed outside the gate budget");
    assert.ok(isStageWorkerSuccess(row.execution, row.metrics, { caseName: row.caseName, stage: row.stage, mode: row.mode, provider: providerId,
      fileName: report.manifestPath, moduleName: "tc", jobId: `${row.manifestIndex}:${row.mode}` }), `Invalid stage worker result ${key}`);
    byStage[row.stage].profiles++; byMode[row.mode].profiles++;
  }
  assert.deepEqual([...designs].sort(), caseNames, "Stage fixture set is incomplete");
  assert.equal(inputIndexes.size, 141, "Stage input set is incomplete"); assert.equal(indexInputs.size, 141, "Manifest worker set is incomplete");
  for (const [counts, actual, expected, label] of [[summary.byStage, byStage, 94, "stage"], [summary.byMode, byMode, 141, "mode"]]) {
    assert.deepEqual(counts, actual, `Stage summary by-${label} differs from actual profiles`);
    assert.ok(Object.values(actual).every(value => value.profiles === expected && value.failed === 0), `Incomplete by-${label} profiles`);
  }
  const profileSha256 = profileDigest(tuples);
  assert.equal(profileSha256, expectedStageProfileSha256(caseNames), "Stage profile fingerprint differs");
  return { passed: 282, designs: 47, stageInputs: 141, profiles: 282, caseNames, manifestSha256: report.manifestSha256, profileSha256,
    byStage, byMode, provider: providerId, fullNode: true, hardInvariants: true, strictRouting: true, fallbackForbidden: true,
    timeoutMs: 45000, completeFixtureSet: true, fullGate: true };
}

