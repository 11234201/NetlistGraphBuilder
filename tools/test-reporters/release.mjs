import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import brief from "./brief.mjs";
import { requiredUnitTests, unitEventPath, unitFailureLine } from "../unit_test_discovery.mjs";

// Keep the normal concise failure diagnostics. Use native test events for the
// gate, so stdout from a test cannot masquerade as a successful test summary.
export default async function* release(events) {
  const skipped = [];
  const files = new Set();
  let summary;
  async function* observe() {
    for await (const event of events) {
      if (event.type === "test:pass") {
        if (event.data.skip) skipped.push(event.data.name);
        else if (event.data.file && event.data.details?.type !== "suite") files.add(unitEventPath(event.data.file));
      }
      if (event.type === "test:summary") summary = event.data;
      yield event;
    }
  }
  yield* brief(observe());
  const counts = summary?.counts;
  if (!summary?.success || counts.failed || counts.cancelled || counts.todo ||
      counts.skipped !== skipped.length || counts.passed + counts.skipped !== counts.tests) {
    throw new Error("Missing or incomplete Node test summary");
  }
  const result = { passed: counts.passed, skipped };
  if (basename(process.argv[1]) === "run-unit-tests.mjs") {
    // A module can register passing tests and then fail during import. The
    // runner already logged that error; Node's test summary cannot see it.
    if (process.exitCode) return;
    try {
      const expected = requiredUnitTests();
      const missing = expected.filter(file => !files.has(file));
      if (missing.length) throw Object.assign(new Error("Missing unit test results: " + missing.slice(0, 10).join(", ")),
        { code: "test.missing-results", missing });
      result.testFiles = expected.length;
    } catch (error) {
      yield unitFailureLine(error, "test.release") + "\n";
      throw error;
    }
  }
  writeFileSync(process.env.NGB_RELEASE_COUNTS, JSON.stringify(result));
}
