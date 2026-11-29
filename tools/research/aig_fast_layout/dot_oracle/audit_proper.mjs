import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { sha256 } from "../../aig_dot_baseline/validation.mjs";
import { createProcessLog } from "../../../../src/app/processLog.js";
import { auditNativeProper } from "./proper_audit.mjs";

const log = createProcessLog({ capacity: 4 });
let inputPath, outputPath;
try {
  assert.equal(process.argv.length, 4, "Usage: audit_proper.mjs NATIVE_RESULT.json NEW_REPORT.json");
  inputPath = resolve(process.argv[2]); outputPath = resolve(process.argv[3]);
  const bytes = await readFile(inputPath), native = JSON.parse(bytes);
  assert.match(native.inputSha256 || "", /^[a-f0-9]{64}$/);
  assert.match(native.executableSha256 || "", /^[a-f0-9]{64}$/);
  assert.equal(sha256(await readFile(native.fileName)), native.inputSha256, "Captured DOT has changed");
  assert.equal(sha256(await readFile(native.binaryPath)), native.executableSha256, "Captured native binary has changed");
  const report = auditNativeProper(native);
  report.provenance = { nativeResultPath: inputPath, nativeResultSha256: sha256(bytes), inputSha256: native.inputSha256,
    executableSha256: native.executableSha256, auditModuleSha256: sha256(await readFile(new URL("./proper_audit.mjs", import.meta.url))) };
  await writeFile(outputPath, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  process.stdout.write(JSON.stringify({ outputPath, ...report.summary, objective: report.reconstructedObjective }) + "\n");
  if (report.reconstructedObjective.constraintViolationCount) process.exitCode = 1;
} catch (error) {
  log.append({ level: "error", phase: "layout", message: "Native proper-graph audit failed",
    details: { operation: "aig-dot-proper-audit", code: error.code || "AIG_DOT_PROPER_AUDIT_FAILED", inputPath, outputPath,
      diagnostic: error.diagnostic, location: import.meta.url, error } });
  process.stderr.write(log.toJsonLines() + "\n"); process.exitCode = 1;
}
