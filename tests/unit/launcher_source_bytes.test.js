import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";

const shellSources = ["ngb", "tools/start-preview.sh", "tools/terminal_log.sh"];

test("POSIX launcher and sourced helpers retain executable LF source bytes", async () => {
  for (const path of shellSources) {
    const source = await readFile(new URL("../../" + path, import.meta.url));
    assert.ok(source.subarray(0, 20).equals(Buffer.from("#!/usr/bin/env bash\n")),
      path + ": keep the Bash shebang at byte zero without a BOM or CRLF");
    assert.equal(source.includes(13), false, path + ": CR bytes break Bash parsing on Linux");
    assert.equal(source.at(-1), 10, path + ": keep the final LF");
  }
});
