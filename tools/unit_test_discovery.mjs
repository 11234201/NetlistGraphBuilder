import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createProcessLog } from "../src/app/processLog.js";

const repository = fileURLToPath(new URL("../", import.meta.url));
const scope = "tests/unit";

function reject(code, message, fileName) {
  throw Object.assign(new Error(message + ": " + fileName), { code, fileName });
}

// The runner, release evidence and read-only context index share one list.
// Reject links (including directory junctions) instead of following aliases
// to a duplicate module, a cycle, or a location outside the unit tree.
export function discoverUnitTests(root = repository) {
  const base = realpathSync(root);
  for (const name of ["tests", scope]) {
    if (lstatSync(join(base, name)).isSymbolicLink()) reject("test.path-escape", "Linked test root", name);
  }
  const pending = [scope], files = [];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of readdirSync(join(base, directory), { withFileTypes: true })) {
      const file = directory + "/" + entry.name;
      if (entry.isSymbolicLink() || file.length > 1024 || entry.name.includes("\\")) {
        reject("test.path-escape", "Unsupported test path", file);
      }
      if (entry.isDirectory()) pending.push(file);
      else if (entry.name.endsWith(".test.js")) {
        if (!entry.isFile()) reject("test.invalid-file", "Expected a regular unit test file", file);
        if (!statSync(join(base, file)).size) reject("test.empty-file", "Empty unit test file", file);
        files.push(file);
      }
    }
  }
  return files.sort();
}

// An isolated context query can legitimately have no test references.
// An execution or release gate must actually have tests to verify.
export function requiredUnitTests() {
  const files = discoverUnitTests();
  if (!files.length) reject("test.empty-suite", "No unit tests found", scope);
  return files;
}

export function unitEventPath(file) {
  return relative(repository, file.startsWith("file:") ? fileURLToPath(file) : file).split(sep).join("/");
}

export function unitFailureLine(error, operation, fileName) {
  const log = createProcessLog({ capacity: 1 });
  log.append({ level: "error", phase: "runtime", message: "Unit test verification failed",
    details: { operation, code: error?.code || "test.runner-failed", fileName: error?.fileName || fileName,
      missing: error?.missing, error } });
  return log.toJsonLines();
}
