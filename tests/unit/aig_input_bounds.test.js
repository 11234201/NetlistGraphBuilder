import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { importTimingSource } from "../../src/domains/netlist/timing_import.js";
import { readAigSourceFile } from "../../src/app/aig_level_input.js";
import { createAigCollection } from "../../src/app/aig_collection.js";
import { createImportRequests } from "../../src/application/import_requests.js";

test("explicit Timing imports reject AIGER content and leave ordinary aig point names valid", () => {
  const aag = readFileSync(new URL("../fixtures/aig/shared_cone_reference.aag", import.meta.url), "utf8");
  for (const suffix of ["rpt", "log", "sta", "timing", "txt"]) {
    const name = "design." + suffix;
    assert.throws(() => importTimingSource(aag, { name }), error => {
      assert.equal(error.code, "aig.unsupported-aiger");
      assert.deepEqual(error.diagnostic, { file: name, line: 1, column: 1 });
      return true;
    });
  }
  assert.equal(importTimingSource("aig 1 2").summary.recordCount, 1);
});

test("bounded AIG decoding counts UTF-16 characters through BOM and split UTF-8, stops on cancellation", async () => {
  const text = "界".repeat(350000) + "😀";
  const blob = new Blob(["\uFEFF" + text]);
  assert.equal(await readAigSourceFile(blob, undefined, text.length), text);
  await assert.rejects(readAigSourceFile(blob, undefined, text.length - 1), { code: "COLLECTION_LIMIT" });
  const controller = new AbortController();
  let slices = 0;
  const file = { size: blob.size, slice(start, end) {
    slices++;
    controller.abort();
    return blob.slice(start, end);
  } };
  await assert.rejects(readAigSourceFile(file, controller.signal, text.length), { name: "AbortError" });
  assert.equal(slices, 1);
});

test("the first Add parses the opening member only at activation and publishes the validated format", async () => {
  const inputs = ["one", "two"].map(name => ({ name, text: name }));
  for (const fail of ["one", "two", null]) {
    const seen = [];
    const parse = input => {
      seen.push(input.name);
      if (fail === input.name) throw new Error("bad graph");
      return "blif";
    };
    const collection = createAigCollection({
      validate: parse, render() {},
      activate(input, view, request) { collection.commit({ ...input, format: parse(input) }, null, request); }
    });
    const pending = collection.add(inputs, createImportRequests().begin());
    if (fail) {
      await assert.rejects(pending, error => error.files.find(row => row.status === "failed").name === fail);
      assert.deepEqual(collection.list(), []);
    } else {
      const { added } = await pending;
      assert.deepEqual(added.map(graph => [graph.name, graph.format]), [["one", "blif"], ["two", "blif"]]);
      assert.deepEqual(seen.sort(), ["one", "two"]);
    }
  }
});

test("cancel during first Add activation leaves no published graph or pending batch", async () => {
  const request = createImportRequests().begin();
  const inputs = ["one", "two"].map(name => ({ name, text: name }));
  const collection = createAigCollection({
    render() {}, validate() { return "blif"; },
    async activate(input, view, ticket) {
      await Promise.resolve();
      ticket.signal.throwIfAborted();
      collection.commit(input, view?.graphId, ticket);
    }
  });
  const pending = collection.add(inputs, request);
  request.cancel();
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(collection.list(), []);
  collection.commit(inputs[0]);
  assert.equal(collection.list().length, 1);
});
