import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";

export const CORPUS_VERSION = 1;
export function buildCorpus(size = 80) {
  if (!Number.isInteger(size) || size < 2 || size > 250) throw new Error("Synthetic size must be an integer from 2 to 250");
  const fixtures = [
    ["shared-dot", "tests/fixtures/aig/shared_cone.dot", "abc-dot"],
    ["shared-blif", "tests/fixtures/aig/shared_cone.blif", "blif"],
    ["structure", "examples/aig_structure_demo.blif", "blif"],
    ["names", "examples/aig_mapped_names.blif", "blif"],
    ["escaped-labels", "tests/fixtures/aig/escaped_labels.blif", "blif"],
    ["duplicate-and", "tests/fixtures/aig/duplicate_and.blif", "blif"]
  ].map(([id, path, format]) => ({ id, path, format, scope: "whole" }));
  return [...fixtures,
    { id: "names-level", path: "examples/aig_mapped_names.blif", levelPath: "examples/aig_mapped_names.level", format: "blif", scope: "whole" },
    { id: "structure-focused", path: "examples/aig_structure_demo.blif", format: "blif", scope: "focused", focus: { kind: "and", position: "middle", faninDepth: 1, fanoutDepth: 1 } },
    ...["wide", "chain", "reconvergent", "high-fanout"].map(kind => ({ id: kind, kind, size, format: "blif", scope: "whole" }))];
}

export async function readCaseInput(root, definition) {
  return { text: definition.path ? await readFile(resolve(root, definition.path), "utf8") : buildSynthetic(definition.kind, definition.size),
    ...(definition.levelPath && { levelText: await readFile(resolve(root, definition.levelPath), "utf8") }) };
}

export async function loadExternalCorpus(path) {
  const fullPath = resolve(path);
  const document = JSON.parse(await readFile(fullPath, "utf8"));
  if (!Array.isArray(document.cases) || !document.cases.length) throw new Error("External corpus requires a non-empty cases array");
  const ids = new Set();
  return document.cases.map(item => {
    if (!item || !/^[a-z0-9][a-z0-9_-]{0,80}$/.test(item.id || "")) throw new Error("External corpus has an invalid case id");
    if (ids.has(item.id)) throw new Error(`Duplicate corpus id: ${item.id}`);
    ids.add(item.id);
    if (typeof item.path !== "string" || !item.path || !["blif", "abc-dot"].includes(item.format)) throw new Error(`Invalid path/format for corpus case ${item.id}`);
    if (item.levelPath !== undefined && (typeof item.levelPath !== "string" || !item.levelPath)) throw new Error(`Invalid levelPath for corpus case ${item.id}`);
    return { id: item.id, path: resolve(dirname(fullPath), item.path), format: item.format, scope: "whole",
      ...(item.levelPath && { levelPath: resolve(dirname(fullPath), item.levelPath) }), ...(item.source && { source: item.source }) };
  });
}

// Same topology families as tools/benchmark-aig.mjs. The generated input is
// saved verbatim and hashed; size is explicit, never inferred from node count.
export function buildSynthetic(kind, size) {
  if (!["wide", "chain", "reconvergent", "high-fanout"].includes(kind)) throw new Error(`Unknown synthetic topology: ${kind}`);
  const inputs = ["a", "b", ...Array.from({ length: size }, (_, i) => `p${i}`)];
  const declarations = [], outputs = [];
  for (let i = 0; i < size; i++) {
    const previous = i ? `g${i - 1}` : "a";
    if (kind === "wide") declarations.push(`.names p${i} b g${i}\n11 1`);
    else if (kind === "chain") declarations.push(`.names ${previous} b g${i}\n11 1`);
    else if (kind === "high-fanout") declarations.push(`.names a p${i} g${i}\n${i % 2 ? "01" : "11"} 1`);
    else {
      declarations.push(`.names ${previous} p${i} left${i}\n11 1`, `.names ${previous} b right${i}\n01 1`, `.names left${i} right${i} g${i}\n11 1`);
    }
    if (kind === "wide" || kind === "high-fanout" || i === size - 1) outputs.push(`g${i}`);
  }
  return `.model ${kind}\n.inputs ${inputs.join(" ")}\n.outputs ${outputs.join(" ")}\n${declarations.join("\n")}\n.end\n`;
}
