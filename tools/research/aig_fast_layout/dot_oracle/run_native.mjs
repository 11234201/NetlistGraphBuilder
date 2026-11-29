import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { sha256 } from "../../aig_dot_baseline/validation.mjs";
import { createProcessLog } from "../../../../src/app/processLog.js";

const log = createProcessLog({ capacity: 10 });
let output, created = false;
try {
  const args = process.argv.slice(2), options = { phase: "full" };
  for (let i = 0; i < args.length; i += 2) {
    assert.ok(["--binary", "--input", "--phase", "--output"].includes(args[i]) && args[i + 1], "Usage: --binary FILE --input DOT --phase 1|2|3|full --output NEW_DIRECTORY");
    options[args[i].slice(2)] = args[i + 1];
  }
  assert.ok(options.binary && options.input && options.output);
  assert.ok(["1", "2", "3", "full"].includes(options.phase));
  output = resolve(options.output);
  await mkdir(dirname(output), { recursive: true }); await mkdir(output); created = true;
  const inputPath = resolve(options.input), binaryPath = resolve(options.binary);
  const input = await readFile(inputPath), binary = await readFile(binaryPath);
  const inputSha256 = sha256(input), executableSha256 = sha256(binary);
  const started = performance.now();
  const execution = await promisify(execFile)(binaryPath, [inputPath, options.phase], {
    timeout: 20000, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024, encoding: "utf8" });
  const processWallMs = performance.now() - started;
  assert.equal(sha256(await readFile(inputPath)), inputSha256, "Native input changed during execution");
  assert.equal(sha256(await readFile(binaryPath)), executableSha256, "Native executable changed during execution");
  const native = JSON.parse(execution.stdout);
  assert.ok(["aig-dot-native-oracle.v1", "aig-dot-native-oracle.v2"].includes(native.schema));
  assert.equal(native.graphvizVersion, "16.1.0");
  assert.equal(native.oraclePhase, options.phase);
  assert.equal(native.fileName, inputPath);
  const result = { ...native, inputSha256, executableSha256, binaryPath, processWallMs,
    inputUnchanged: true, executableUnchanged: true, timeoutMs: 20000 };
  await writeFile(join(output, "input.dot"), input);
  await writeFile(join(output, "result.json"), JSON.stringify(result, null, 2) + "\n");
  await writeFile(join(output, "stderr.txt"), execution.stderr);
  process.stdout.write(JSON.stringify({ status: "completed", output, phase: options.phase, nodes: native.nodes.length,
    fastNodes: native.fastNodes.length, inputSha256, executableSha256 }) + "\n");
} catch (error) {
  log.append({ level: "error", phase: "layout", message: "Native Graphviz phase capture failed",
    details: { operation: "aig-dot-native-run", code: "AIG_DOT_NATIVE_RUN_FAILED", error } });
  process.stderr.write(log.toJsonLines() + "\n");
  if (created) await writeFile(join(output, "failure.jsonl"), log.toJsonLines() + "\n").catch(() => {});
  process.exitCode = 1;
}
