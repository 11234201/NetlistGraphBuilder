import { writeFileSync } from "node:fs";
import brief from "./brief.mjs";

// Keep the normal concise failure diagnostics. Use native test events for the
// gate, so stdout from a test cannot masquerade as a successful test summary.
export default async function* release(events) {
  const skipped = [];
  let summary;
  async function* observe() {
    for await (const event of events) {
      if (event.type === "test:pass" && event.data.skip) skipped.push(event.data.name);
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
  writeFileSync(process.env.NGB_RELEASE_COUNTS, JSON.stringify({ passed: counts.passed, skipped }));
}
