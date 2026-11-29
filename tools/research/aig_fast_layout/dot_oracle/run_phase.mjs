import { Worker } from "node:worker_threads";
import { runCaseWorker } from "../../aig_dot_baseline/worker_runner.mjs";

export const ORACLE_PHASES = Object.freeze(["1", "2", "3", "full"]);
export function runOraclePhase(definition, options = {}) {
  return runCaseWorker(definition, { ...options, timeoutMs: 20000,
    operation: "aig-dot-phase-oracle", codePrefix: "AIG_DOT_ORACLE",
    workerFactory: data => new Worker(new URL("./worker.mjs", import.meta.url), { workerData: data }) });
}
