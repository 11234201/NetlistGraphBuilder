import { readFile, writeFile, readdir, mkdir } from "node:fs/promises";
import { resolve, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { cpus, platform, arch, release, totalmem, loadavg } from "node:os";
import { execFileSync } from "node:child_process";
import { buildCorpus, loadExternalCorpus, CORPUS_VERSION } from "./corpus.mjs";
import { runCaseWorker } from "./worker_runner.mjs";
import { sha256, hashJson } from "./validation.mjs";
import { createProcessLog } from "../../../src/app/processLog.js";
import { escapeHtml } from "../../../src/ui/html.js";
import { AIG_GRAPHVIZ_POLICY, AIG_DISPLAY_VERSION, AIG_FONT } from "../../../src/domains/aig/aig_projection.js";
import { AIG_ABC_GRAPHVIZ_POLICY } from "../../../src/domains/aig/abc_projection.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const args = process.argv.slice(2), options = { repeats: 3, size: 80, views: ["standard", "abc"] };
let output, outputCreated = false;
const log = createProcessLog({ capacity: 200 });
try {
  for (let i = 0; i < args.length; i++) {
    const key = args[i], value = args[++i];
    if (!value) throw new Error(`Missing argument for ${key}`);
    if (key === "--output") options.output = value;
    else if (key === "--corpus") options.corpus = resolve(value);
    else if (key === "--case") options.case = value;
    else if (key === "--view" && ["standard", "abc"].includes(value)) options.views = [value];
    else if (key === "--repeats" && /^\d+$/.test(value)) options.repeats = Number(value);
    else if (key === "--size" && /^\d+$/.test(value)) options.size = Number(value);
    else throw new Error(`Unknown or invalid argument ${key}`);
  }
  if (options.repeats < 1 || options.repeats > 20) throw new Error("repeats must be from 1 to 20");
  let corpus = options.corpus ? await loadExternalCorpus(options.corpus) : buildCorpus(options.size);
  if (options.case) {
    corpus = corpus.filter(item => item.id === options.case);
    if (!corpus.length) throw new Error(`Unknown case: ${options.case}`);
  }
  output = resolve(root, options.output || `dc_runs/aig_dot_baseline/${new Date().toISOString().replace(/[:.]/g, "-")}`);
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output); // EEXIST is intentional: never refresh an existing oracle.
  outputCreated = true;
  const sourceFiles = {};
  for (const directory of ["src", "vendor/graphviz", "tools/research/aig_dot_baseline"]) {
    for (const path of await filesUnder(resolve(root, directory))) sourceFiles[relative(root, path).replaceAll("\\", "/")] = sha256(await readFile(path));
  }
  let gitHead = null, gitStatus = null;
  try {
    gitHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    gitStatus = execFileSync("git", ["status", "--short"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch { /* Hashes, rather than Git availability, identify a transferred snapshot. */ }
  const vendor = JSON.parse(await readFile(resolve(root, "vendor/graphviz/manifest.json"), "utf8"));
  for (const file of vendor.files) {
    if (sha256(await readFile(resolve(root, "vendor/graphviz", file.path))) !== file.sha256) throw new Error(`Vendor checksum mismatch: ${file.path}`);
  }
  const manifest = { schema: "aig-dot-baseline.v1", createdAt: new Date().toISOString(), root, output,
    provider: "graphviz-dot", corpusVersion: CORPUS_VERSION, options, corpus, timeoutPerPhaseMs: 20000,
    vendor, ...(options.corpus && { externalCorpusSha256: sha256(await readFile(options.corpus)) }),
    displayVersion: AIG_DISPLAY_VERSION, font: AIG_FONT,
    policies: { standard: AIG_GRAPHVIZ_POLICY, abc: { ...AIG_GRAPHVIZ_POLICY, ...AIG_ABC_GRAPHVIZ_POLICY } },
    environment: { node: process.version, platform: platform(), arch: arch(), release: release(), cpu: cpus()[0]?.model,
      logicalCpus: cpus().length, totalMemoryBytes: totalmem(), initialLoadAverage: loadavg(), locale: Intl.DateTimeFormat().resolvedOptions() },
    gitHead, gitStatus, sourceFiles, sourceTreeSha256: hashJson(sourceFiles),
    limitations: ["Three warm repeats are a baseline sample, not a precise tail-latency estimate.",
      "Node Scene serialization is not browser first-frame rendering.", "Geometry checks do not establish full curve/node or curve/curve collision correctness.",
      "Font family is fixed in SVG; rasterization fonts and browser must be recorded separately."] };
  await save("manifest.json", manifest);
  const cases = [];
  for (const item of corpus) for (const viewStyle of options.views) {
    const directory = `${item.id}--${viewStyle}`;
    const caseOutput = join(output, directory);
    await mkdir(caseOutput);
    const result = await runCaseWorker({ ...item, viewStyle, root, output: caseOutput, repeats: options.repeats, graphvizVersion: vendor.graphvizVersion });
    await writeFile(join(caseOutput, "failure.jsonl"), result.logs ? result.logs + "\n" : "");
    const { logs, ...record } = result;
    await writeFile(join(caseOutput, "outcome.json"), JSON.stringify(record, null, 2) + "\n");
    cases.push({ ...record, directory });
    process.stdout.write(JSON.stringify({ case: item.id, viewStyle, status: record.status,
      engineWarmMedianMs: record.timingsMs?.engineWarm.median, failurePhase: record.failurePhase }) + "\n");
    await save("summary.json", summarize(cases, manifest));
  }
  const summary = summarize(cases, manifest);
  const pairChecks = options.views.map(viewStyle => {
    const pair = ["shared-dot", "shared-blif"].map(id => cases.find(item => item.id === id && item.viewStyle === viewStyle));
    if (pair.some(item => !item)) return { viewStyle, status: "not-run" };
    if (pair.some(item => item.status !== "completed")) return { viewStyle, status: "failed-case" };
    return { viewStyle, status: pair[0].semanticSha256 === pair[1].semanticSha256 && pair[0].geometrySha256 === pair[1].geometrySha256 ? "equal" : "mismatch" };
  });
  summary.pairedFormats = pairChecks;
  for (const pair of pairChecks.filter(item => item.status === "mismatch")) {
    const error = new Error(`Shared DOT/BLIF semantic or geometry mismatch in ${pair.viewStyle}`);
    log.append({ level: "error", phase: "layout", message: "AIG paired-format oracle mismatch",
      details: { operation: "aig-dot-baseline-pair", code: "AIG_BASELINE_PAIR_MISMATCH", viewStyle: pair.viewStyle,
        caseIds: ["shared-dot", "shared-blif"], error } });
  }
  await save("summary.json", summary);
  await writeFile(join(output, "failure.jsonl"), log.size ? log.toJsonLines() + "\n" : "");
  await writeFile(join(output, "gallery.html"), gallery(cases));
  const artifactFiles = {};
  for (const path of await filesUnder(output)) artifactFiles[relative(output, path).replaceAll("\\", "/")] = sha256(await readFile(path));
  await save("artifacts.sha256.json", artifactFiles);
  if (cases.some(item => item.status !== "completed") || pairChecks.some(item => ["failed-case", "mismatch"].includes(item.status))) process.exitCode = 1;
  process.stdout.write(JSON.stringify({ output, completed: summary.completed, failed: summary.failed, pairedFormats: pairChecks }) + "\n");
} catch (error) {
  log.append({ level: "error", phase: "layout", message: "AIG baseline capture could not complete",
    details: { operation: "aig-dot-baseline-run", code: "AIG_BASELINE_RUN_FAILED", error } });
  // Never write into an existing oracle if initial output creation failed.
  process.stderr.write(log.toJsonLines() + "\n");
  if (outputCreated) {
    try { await writeFile(join(output, "failure.jsonl"), log.toJsonLines() + "\n"); } catch { /* Preserve the original run failure on stderr. */ }
  }
  process.exitCode = 1;
}

async function save(name, value) { await writeFile(join(output, name), JSON.stringify(value, null, 2) + "\n"); }
async function filesUnder(directory) {
  const files = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}
function summarize(cases, manifest) {
  return { schema: manifest.schema, provider: manifest.provider, createdAt: manifest.createdAt, sourceTreeSha256: manifest.sourceTreeSha256,
    graphvizVersion: manifest.vendor.graphvizVersion, policies: manifest.policies, repeats: options.repeats,
    completed: cases.filter(item => item.status === "completed").length, failed: cases.filter(item => item.status !== "completed").length, cases };
}
function gallery(cases) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>AIG Graphviz dot baseline</title>
<style>body{font:15px Arial,sans-serif;margin:24px;background:#edf2f7;color:#10243a}main{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px}article{background:white;border:1px solid #cbd5e1;border-radius:8px;padding:16px;overflow:hidden}img{display:block;width:100%;height:520px;object-fit:contain;background:#f4f6f8}h2{font-size:18px}p{line-height:1.5}a{color:#176298}code{font-size:12px}</style>
<h1>AIG Graphviz dot baseline</h1><p>Production Graphviz curves / Standard and Logic View. Images use the production Scene and standalone SVG exporter. Open SVG for full size. Coordinates are an oracle, not a future-provider equality requirement. Font fallback depends on the viewing machine.</p><main>${cases.map(item => `<article><h2>${escapeHtml(item.id)} · ${item.viewStyle === "abc" ? "Logic View" : "Standard"}</h2><p>${escapeHtml(item.status)} · ${escapeHtml(item.scope || "")} · ${item.quality ? `${item.quality.nodes} nodes / ${item.quality.edges} edges · warm median ${item.timingsMs.engineWarm.median.toFixed(2)} ms` : escapeHtml(item.error?.message)}</p>${item.status === "completed" ? `<a href="${item.directory}/scene.svg"><img src="${item.directory}/scene.svg" alt="${escapeHtml(item.id)} ${item.viewStyle}"></a><p><a href="${item.directory}/geometry.json">Geometry</a> · <a href="${item.directory}/input.dot">DOT</a> · <a href="${item.directory}/outcome.json">Metrics</a></p>` : `<a href="${item.directory}/failure.jsonl">Failure details</a>`}</article>`).join("")}</main></html>`;
}
