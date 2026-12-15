import { createProcessLog } from "../src/app/processLog.js";

// The existing fixture gates count decoded JavaScript string length. Decode
// across pipe boundaries before measuring either stdout or the stderr tail.
const STDOUT_CODE_UNITS = 2 * 1024 * 1024;

export function collectFixtureWorker(child, { started, timeoutMs, stderrLimit, suite, context }) {
  return new Promise(resolve => {
    let stdout = "", stderr = "", timedOut = false, outputLimited = false, settled = false, failure;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    function record(error) {
      const log = createProcessLog();
      failure = log.append({ level: "error", phase: "graph", message: "Fixture worker failed",
        details: { operation: suite + ".verify", code: suite + (outputLimited ? ".output-limit" : ".failed"),
          ...context, error } });
    }
    function stop(error) {
      if (settled || failure || timedOut) return;
      clearTimeout(timer);
      stdout = "";
      record(error);
      child.kill("SIGKILL");
    }
    function finish(code, signal) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut, outputLimited, elapsedMs: Date.now() - started,
        ...(failure && { failure }) });
    }

    child.stdout.setEncoding("utf8").on("data", text => {
      if (settled || failure || timedOut) return;
      const observed = stdout.length + text.length;
      if (observed > STDOUT_CODE_UNITS) {
        outputLimited = true;
        stop(Object.assign(new RangeError("Fixture worker exceeded stdout limit"), {
          code: "WORKER_OUTPUT_LIMIT", diagnostic: { unit: "UTF-16 code units", limit: STDOUT_CODE_UNITS, observed }
        }));
      } else stdout += text;
    });
    child.stderr.setEncoding("utf8").on("data", text => {
      stderr = (stderr + text).slice(-stderrLimit);
      if (/^[\uDC00-\uDFFF]/.test(stderr)) stderr = stderr.slice(1);
    });
    child.stdout.once("error", stop);
    child.stderr.once("error", stop);
    child.once("error", error => {
      if (settled) return;
      if (!failure && !timedOut) record(error);
      finish(null);
    });
    child.once("close", finish);
  });
}
