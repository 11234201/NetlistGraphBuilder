import { pathToFileURL, fileURLToPath } from "node:url";
import { join } from "node:path";
import { requiredUnitTests, unitFailureLine } from "./unit_test_discovery.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
let current;
try {
  for (const file of requiredUnitTests()) {
    current = file;
    await import(pathToFileURL(join(root, file)));
  }
} catch (error) {
  process.exitCode = 1;
  process.stderr.write(unitFailureLine(error, current ? "test.import" : "test.discover", current) + "\n");
}
