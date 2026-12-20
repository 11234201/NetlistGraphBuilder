import { performance } from "node:perf_hooks";
import { importAigSource } from "../src/domains/aig/aig_import.js";
import { sanitizeLogDetails } from "../src/foundation/log_details.js";
import { sharedAigCase, sharedBlif } from "../tests/helpers/aig_symmetry_cases.js";

// node tools/benchmark_aig_symmetry.mjs [kind[:width[:depth]] ...]
// No arguments runs all fixtures. For example, "ring" includes disconnected
// rings and live, reduced rings; "ring:64:1" selects just one of them.
const sizes = (kind, widths, depth = 0) => widths.map(width => ({ kind, width, depth }));
const cases = [
  ...sizes("fork", [8, 16, 64, 128]), ...sizes("loose", [8, 12, 100]),
  ...sizes("series", [8, 12, 64]), ...sizes("triangles", [12, 18, 120]),
  ...sizes("ring", [16, 48, 96, 256]), ...sizes("necklace", [16, 128]),
  ...sizes("full", [8, 12, 24, 32, 40]), ...sizes("biclique", [12, 32]),
  ...sizes("butterfly", [16, 64]), ...sizes("twins", [8, 16, 64]),
  ...sizes("braid", [32, 64, 128]),
  ...sizes("square", [16, 32], 1), ...sizes("blocks", [32, 64, 128], 1),
  ...sizes("cross", [16, 64], 2), ...sizes("cross", [32], 3),
  ...sizes("split", [16, 32, 64], 1), ...sizes("ring", [64, 128], 1), ...sizes("stride", [64], 3),
  ...sizes("mixed", [64], 1)
];
const orders = ["forward", "reverse", "shuffle"];
const key = ({ kind, width, depth }) => [kind, width, depth].join(":");

// Keep the original declaration order and signal names. Several families
// intentionally drive the PO from a, leaving whole components unused. The
// unused g0..gN layer of series likewise participates in normalization.
function stressBlif(kind, width, order) {
  const lines = [];
  function and(x, y, id, phase = "11") {
    lines.push(".names " + x + " " + y + " " + id + "\n" + phase + " 1");
    return id;
  }
  function fold(layer) {
    let id = 0;
    while (layer.length > 1) {
      const next = [];
      for (let i = 0; i < layer.length; i += 2) {
        next.push(i + 1 < layer.length ? and(layer[i], layer[i + 1], "t" + ++id) : layer[i]);
      }
      layer = next;
    }
    return layer[0];
  }
  let out = "a";
  let layer = Array.from({ length: width }, (_, i) => and("a", "b", "g" + i));
  if (kind === "fork" || kind === "loose") {
    const roots = layer.map((x, i) => and(and(x, "a", "l" + i), and(x, "b", "r" + i), "z" + i));
    if (kind === "fork") out = fold(roots);
  } else if (kind === "series") {
    for (let i = 0; i < width; i++) {
      const f = and(out, "b", "f" + i), h = and(out, "b", "h" + i);
      const l = and(f, "a", "l" + i), r = and(h, "a", "r" + i);
      const p = and(f, "b", "p" + i), q = and(h, "b", "q" + i);
      out = and(and(l, r, "s" + i), and(p, q, "v" + i), "z" + i);
    }
  } else if (["ring", "necklace", "triangles", "braid"].includes(kind)) {
    const rotate = i => kind === "triangles" ? i - i % 3 + (i + 1) % 3 : (i + 1) % width;
    for (let k = 0; k < (kind === "braid" ? 4 : 1); k++) {
      layer = layer.map((x, i) => and(x, layer[rotate(i)], "h" + k + "x" + i));
    }
    if (kind === "necklace" || kind === "braid") out = fold(layer);
  } else if (kind === "full" || kind === "biclique") {
    for (let i = 0; i < width; i++) {
      for (let j = i + 1; j < width; j++) {
        if (kind === "full" || (i < width / 2 && j >= width / 2)) and(layer[i], layer[j], "t" + i + "x" + j);
      }
    }
  } else if (kind === "butterfly") {
    for (let d = 1; d < width; d *= 2) {
      layer = layer.map((x, i) => and(x, layer[i ^ d], "h" + d + "x" + i, i & d ? "01" : "11"));
    }
    out = fold(layer);
  } else if (kind === "twins") {
    for (let k = 0; k < 5; k++) layer = layer.map((x, i) => and(x, layer[i ^ 1], "x" + k + "x" + i));
    out = fold(layer);
  } else throw new Error("Unknown stress family " + kind);

  if (order === "reverse") lines.reverse();
  if (order === "shuffle") {
    let seed = 20261220;
    for (let i = lines.length - 1; i > 0; i--) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [lines[i], lines[j]] = [lines[j], lines[i]];
    }
  }
  return [".model s", ".inputs a b", ".outputs " + out, ...lines, ".end"].join("\n");
}

function selectCases(filters) {
  const selected = new Set();
  for (const filter of filters) {
    const hits = cases.filter(item => key(item) === filter || key(item).startsWith(filter + ":"));
    if (!hits.length) throw new Error("Unknown case " + filter + ". Use --list to see all cases.");
    for (const item of hits) selected.add(item);
  }
  return filters.length ? [...selected] : cases;
}

function run(selected) {
  let slowest, imports = 0, passed = 0;
  for (const item of selected) {
    const { kind, width, depth } = item;
    const fixture = depth ? sharedAigCase(kind, width, depth) : null;
    const times = [];
    let baseline, nodes;
    for (const order of orders) {
      const text = fixture ? sharedBlif(fixture, order) : stressBlif(kind, width, order);
      const gates = text.match(/^\s*\.names /gm).length;
      const start = performance.now();
      try {
        const { model } = importAigSource(text);
        const ms = performance.now() - start;
        imports++;
        nodes = model.nodes.length;
        if (nodes !== gates + 3 || model.edges.length !== gates * 2 + 1) throw new Error("Unexpected node or edge count");
        // Only physical source coordinates change with statement order.
        const view = JSON.stringify(model, (k, v) => k === "line" || k === "column" ? undefined : v);
        if (baseline !== undefined && baseline !== view) throw new Error("Normalized model differs from forward order");
        baseline ??= view;
        times.push(Math.round(ms));
        if (!slowest || ms > slowest.ms) slowest = { case: key(item), order, ms };
      } catch (error) {
        console.error(JSON.stringify(sanitizeLogDetails({ operation: "aig.symmetry.benchmark", case: key(item), order,
          code: error.code || "aig.symmetry.failed", error })));
        process.exitCode = 1;
        break;
      }
    }
    if (times.length === orders.length) {
      passed++;
      console.log("PASS", kind, width, depth, nodes, ...times);
    }
  }
  console.log(JSON.stringify({ cases: selected.length, passed, imports, orders, unit: "ms",
    slowest: slowest && { ...slowest, ms: Math.round(slowest.ms) } }));
}

const args = process.argv.slice(2);
if (args.includes("--help")) console.log("node tools/benchmark_aig_symmetry.mjs [--list | kind[:width[:depth]] ...]");
else if (args.includes("--list")) console.log(cases.map(key).join("\n"));
else run(selectCases(args));
