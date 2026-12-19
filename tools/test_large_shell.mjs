import { spawnSync } from "node:child_process";
import { sanitizeLogDetails } from "../src/foundation/log_details.js";

// Collect every suite's evidence, even when a previous performance target failed.
const suites = process.argv.includes("--real") ? [
  [process.execPath, "tests/e2e/hierarchy_timing_e2e.mjs"],
  [process.execPath, "tests/e2e/large_corpus_provider_e2e.mjs"],
  [process.execPath, "tests/e2e/large_real_corpus_e2e.mjs"],
  [process.execPath, "tools/test_large_hierarchy.mjs"]
] : [
  [process.env.NGB_PYTHON || "python3", "-B", "tests/e2e/large_shell_clients_e2e.py"],
  ...["large_lazy_bootstrap_e2e", "large_shell_supersede_storm_e2e",
    "large_provider_concurrent_pass_e2e", "large_shell_interaction_performance"]
    .map(name => [process.execPath, "tests/e2e/" + name + ".mjs"])
];
for (const [binary, ...args] of suites) {
  const result = spawnSync(binary, args, { stdio: "inherit" });
  if (result.status !== 0 || result.error) {
    console.error(JSON.stringify(sanitizeLogDetails({ operation: "large-shell.suite",
      code: result.error?.code || "large-shell.failed", fileName: args.at(-1), error: result.error,
      exitCode: result.status, signal: result.signal })));
    process.exitCode = 1;
  }
}
