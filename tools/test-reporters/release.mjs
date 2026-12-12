import { readdirSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import brief from "./brief.mjs";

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
        else if (event.data.file) files.add(basename(event.data.file));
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
    // http_transport executes assertions at import, without registering a node:test case.
    const expected = readdirSync(new URL("../../tests/unit/", import.meta.url), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith(".test.js") && entry.name !== "http_transport.test.js");
    const missing = expected.filter(entry => !files.has(entry.name));
    if (missing.length) throw new Error("Missing unit test results: " + missing.map(entry => entry.name).join(", "));
    result.testFiles = expected.length;
  }
  writeFileSync(process.env.NGB_RELEASE_COUNTS, JSON.stringify(result));
}
