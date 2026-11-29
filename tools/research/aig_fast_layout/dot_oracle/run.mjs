import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { dirname, resolve, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { runOraclePhase, ORACLE_PHASES } from "./run_phase.mjs";
import { sha256, hashJson } from "../../aig_dot_baseline/validation.mjs";
import { projectAigDot } from "../../../../src/domains/aig/aig_projection.js";
import { createProcessLog } from "../../../../src/app/processLog.js";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const log = createProcessLog({ capacity: 100 });
let output, created = false;
try {
  const args = process.argv.slice(2), options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!["--baseline-case", "--output"].includes(args[i]) || !args[i + 1]) throw new Error("Usage: --baseline-case DIRECTORY --output NEW_DIRECTORY");
    options[args[i].slice(2)] = resolve(args[i + 1]);
  }
  assert.ok(options["baseline-case"] && options.output, "Both baseline-case and output are required");
  output = options.output;
  await mkdir(dirname(output), { recursive: true }); await mkdir(output); created = true;
  const baselineDirectory = options["baseline-case"], baselineRoot = dirname(baselineDirectory);
  const hashBytes = await readFile(join(baselineRoot, "artifacts.sha256.json"));
  const frozenHashes = JSON.parse(hashBytes), consumed = {};
  async function frozen(name) {
    const path = join(baselineDirectory, name), key = relative(baselineRoot, path).replaceAll("\\", "/");
    const bytes = await readFile(path), hash = sha256(bytes);
    assert.equal(hash, frozenHashes[key], `Frozen artifact mismatch: ${key}`);
    consumed[key] = hash;
    return bytes.toString("utf8");
  }
  const dot = await frozen("input.dot"), model = JSON.parse(await frozen("model.json"));
  const request = JSON.parse(await frozen("request.json")), outcome = JSON.parse(await frozen("outcome.json"));
  assert.equal(sha256(dot), request.dotSha256);
  assert.equal(projectAigDot(model, request.presentation), dot, "Frozen model does not reproduce DOT");
  assert.equal(request.definition.id, outcome.id); assert.equal(request.presentation.viewStyle, outcome.viewStyle);
  const vendor = JSON.parse(await readFile(join(root, "vendor/graphviz/manifest.json")));
  for (const file of vendor.files) assert.equal(sha256(await readFile(join(root, "vendor/graphviz", file.path))), file.sha256);
  const sourceFiles = {};
  for (const path of await walk(dirname(fileURLToPath(import.meta.url)))) sourceFiles[relative(root, path).replaceAll("\\", "/")] = sha256(await readFile(path));
  for (const path of await walk(join(root, "src"))) sourceFiles[relative(root, path).replaceAll("\\", "/")] = sha256(await readFile(path));
  for (const name of ["worker_runner.mjs", "validation.mjs"]) {
    const path = join(root, "tools/research/aig_dot_baseline", name);
    sourceFiles[relative(root, path).replaceAll("\\", "/")] = sha256(await readFile(path));
  }
  const manifest = { schema: "aig-dot-phase-oracle.v1", createdAt: new Date().toISOString(), vendor,
    id: outcome.id, viewStyle: outcome.viewStyle, baselineDirectory, consumed,
    baselineArtifactManifestSha256: sha256(hashBytes), sourceFiles, sourceTreeSha256: hashJson(sourceFiles),
    dotSha256: request.dotSha256, timeoutPerPhaseMs: 20000 };
  await save("manifest.json", manifest);
  await writeFile(join(output, "input.dot"), dot);
  const phases = [];
  for (const oraclePhase of ORACLE_PHASES) {
    const phaseOutput = join(output, `phase-${oraclePhase}`); await mkdir(phaseOutput);
    const result = await runOraclePhase({ id: outcome.id, viewStyle: outcome.viewStyle, model, dot,
      dotSha256: request.dotSha256, graphvizVersion: vendor.graphvizVersion, oraclePhase,
      geometrySha256: outcome.status === "completed" ? outcome.geometrySha256 : null, output: phaseOutput });
    const { logs, ...record } = result;
    await writeFile(join(phaseOutput, "failure.jsonl"), logs ? logs + "\n" : "");
    await writeFile(join(phaseOutput, "outcome.json"), JSON.stringify(record, null, 2) + "\n");
    phases.push({ ...record, oraclePhase, directory: `phase-${oraclePhase}` });
    await save("summary.json", { schema: manifest.schema, id: outcome.id, viewStyle: outcome.viewStyle,
      completed: phases.filter(value => value.status === "completed").length, phases });
    process.stdout.write(JSON.stringify({ phase: oraclePhase, status: record.status, nodes: record.nodes?.length, failure: record.error?.message }) + "\n");
  }
  const hashes = {};
  for (const path of await walk(output)) hashes[relative(output, path).replaceAll("\\", "/")] = sha256(await readFile(path));
  await save("artifacts.sha256.json", hashes);
  if (phases.some(value => value.status !== "completed")) process.exitCode = 1;
} catch (error) {
  log.append({ level: "error", phase: "layout", message: "Graphviz phase oracle failed",
    details: { operation: "aig-dot-phase-oracle-run", code: "AIG_DOT_ORACLE_RUN_FAILED", error } });
  process.stderr.write(log.toJsonLines() + "\n");
  if (created) await writeFile(join(output, "failure.jsonl"), log.toJsonLines() + "\n").catch(() => {});
  process.exitCode = 1;
}
async function save(name, value) { await writeFile(join(output, name), JSON.stringify(value, null, 2) + "\n"); }
async function walk(directory) {
  const paths = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) paths.push(...await walk(path)); else if (entry.isFile()) paths.push(path);
  }
  return paths;
}
