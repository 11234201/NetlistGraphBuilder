import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { importNetlistSources, importTimingText, parseGoldenInput } from "../../src/domains/netlist/parse_runtime.js";
import { importAigDocument } from "../../src/domains/aig/parse_runtime.js";
import { readAigLevelRows } from "../../src/domains/aig/aig_level_text.js";
import { isAigCiLevelText, readAigCiLevelRows } from "../../src/domains/aig/aig_ci_level_text.js";
import { parseCellConfig } from "../../src/infer/cellConfig.js";
import { createLibertyLibraryService } from "../../src/domains/netlist/liberty_import.js";
import { runCooperativeTask } from "../../src/application/cooperative_task.js";

function fixture(kind, path) {
  const text = readFileSync(new URL("../fixtures/" + path, import.meta.url), "utf8");
  return { kind, name: path.split("/").at(-1), text };
}

// Fixed, public inputs for comparing file models before any workspace binding.
export function serverInputSamples() {
  return [
    fixture("netlist", "multibit/01_vector_mux.v"),
    { kind: "liberty", name: "demo.lib", text: `library(demo) {
  cell(ODD) { pin(X) { direction: input; } pin(Y) { direction: input; }
    pin(R) { direction: output; function: "X ^ Y"; }
    timing() { values("34567.89"); }
  }
}` },
    { kind: "timing", name: "时序.rpt", text: "@module __proto__\n@unit ps\npoint at rt slack\nu/Y 1000 0 -1000" },
    { kind: "timing", name: "paths.json", text: JSON.stringify({ module: "top", unit: "ps",
      paths: [{ id: "setup", starts: ["top/in"], ends: ["top/out"], slack: -30 }] }) },
    fixture("aig", "aig/shared_cone.dot"),
    fixture("aig", "aig/ci_metadata.blif"),
    fixture("level", "aig/ci_metadata.csv"),
    { kind: "level", name: "ci_metadata.level", text: "point,at_level,rt_level,slack_level\nn10,5,-,-2" },
    { kind: "golden", name: "view.json", text: JSON.stringify({
      kind: "netlist-layout-golden", version: 3, moduleName: "top",
      nodes: [{ id: "cell:u3", x: 25, y: -50, width: 60, height: 100 }],
      layoutOptions: { timingBadgeChoices: { u3: [{ pin: "Y", metric: "at" }] } },
      ignored: "discard-me"
    }) },
    fixture("cell-config", "multibit/01_vector_mux_cell_config.json")
  ];
}

// Use the same domain entry points as the page. Do not compare a document ID,
// search index, or the original unfiltered Golden archive as part of file IR.
export async function parseBrowserInput({ kind, name, text }, workerFactory = null) {
  const file = { name, text };
  switch (kind) {
    case "netlist":
      return (await importNetlistSources([file], { workerFactory })).documentEnvelope.model;
    case "liberty":
      return createLibertyLibraryService({ execute: runCooperativeTask }).importText(text, { name });
    case "timing":
      return importTimingText(text, { name, workerFactory });
    case "aig":
      return (await importAigDocument(file, { workerFactory })).model;
    case "level":
      return isAigCiLevelText(text)
        ? { format: "ci", rows: [...readAigCiLevelRows(file)] }
        : { format: "level", rows: [...readAigLevelRows(file)] };
    case "golden": {
      const { golden, ...candidate } = await parseGoldenInput(text, { workerFactory });
      return candidate;
    }
    case "cell-config":
      return parseCellConfig(text);
    default:
      throw new TypeError("Unknown baseline input kind " + kind);
  }
}

// Deep equality alone accepts a copy where a second reference was required.
// Number objects in a stable traversal, preserving array and collection order.
function referenceShape(root) {
  const seen = new Map();
  function visit(value) {
    if (value === null || typeof value !== "object") return value;
    if (seen.has(value)) return ["ref", seen.get(value)];
    seen.set(value, seen.size);
    if (Array.isArray(value)) return ["array", value.map(visit)];
    if (value instanceof Map) return ["map", Array.from(value, ([key, item]) => [visit(key), visit(item)])];
    if (value instanceof Set) return ["set", Array.from(value, visit)];
    const prototype = Object.getPrototypeOf(value);
    assert.ok(prototype === null || prototype === Object.prototype, "Unsupported reference value");
    return [prototype === null ? "dictionary" : "record", Object.keys(value).sort().map(key => [key, visit(value[key])])];
  }
  return visit(root);
}

export function assertEquivalentInput(actual, expected) {
  assert.deepEqual(referenceShape(actual), referenceShape(expected));
}
