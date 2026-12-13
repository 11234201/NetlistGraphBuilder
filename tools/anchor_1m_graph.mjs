import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseVerilog } from "../src/parser/verilogParser.js";
import { parseLiberty } from "../src/parser/liberty_parser.js";
import { buildLibertyModel } from "../src/infer/liberty_model.js";
import { createEmptyCellConfig, parseCellConfig } from "../src/infer/cellConfig.js";
import { buildSchematicGraph } from "../src/netlist/graph.js";
import { applyWorkspaceGraphTransforms } from "../src/domains/netlist/netlist_graph_projection.js";
import { projectNetlistBuses } from "../src/domains/netlist/netlist_bus_projection.js";
import { DEFAULT_LAYOUT_PROVIDER_ID, isLayoutProviderId } from "../src/layout/providerDefaults.js";
import { getNetGroupKey } from "../src/layout/layoutTopology.js";
import { validateLayoutGraph } from "../src/layout/layoutValidator.js";
import { createYosysStageCellConfig } from "./netlist_stage_semantics.mjs";
import { getProductLayoutProvider, layoutProductGraph } from "./layout_product_graph.mjs";

// library is the original .pins JSON (cell type -> pin -> direction).
// Preserve the historical Liberty source name because it occurs in the output.
function stageOptions({ stage, library, liberty }) {
  const mapped = stage === "mapped";
  const cellConfig = mapped ? createEmptyCellConfig() : createYosysStageCellConfig();
  if (library) {
    const records = JSON.parse(readFileSync(library, "utf8"));
    if (!records || typeof records !== "object" || Array.isArray(records)) throw new Error("Invalid pin library");
    const cells = Object.fromEntries(Object.entries(records).map(([type, pins]) => [type, { gateKind: "MACRO", pins }]));
    const macros = parseCellConfig({ ...createEmptyCellConfig(), cells }).cells;
    for (const [type, definition] of Object.entries(macros)) {
      if (Object.hasOwn(cellConfig.cells, type) || Object.hasOwn(cellConfig.operatorProfiles?.definitions ?? {}, type)) continue;
      Object.defineProperty(cellConfig.cells, type, { value: definition, enumerable: true });
    }
  }
  if (liberty && !mapped) throw new Error("Only mapped inputs use Liberty");
  const cellLibrary = liberty ? buildLibertyModel(parseLiberty(readFileSync(liberty, "utf8"))) : undefined;
  return { cellConfig, cellLibrary, connectionMode: "bus" };
}

function netcardOptions(module) {
  const cells = Object.create(null);
  for (const { type, pins } of module.cells) {
    const cell = cells[type] ??= { gateKind: type.startsWith("ms") ? "REGISTER" : "MACRO", pins: Object.create(null) };
    for (const { pin } of pins) cell.pins[pin] = pin === "o" ? "output" : "input";
  }
  return { cellConfig: { ...createEmptyCellConfig(), cells }, connectionMode: "bus" };
}

// Read the actual Verilog in each worker. The historical .v8 cache is neither
// a portable input nor required for constructing the same module graphs.
export function prepareInput(spec) {
  const { kind, stage, top, netcard = false } = spec;
  if (!["full", "modules"].includes(kind) || !["proc", "coarse", "mapped"].includes(stage)) {
    throw new Error("Invalid benchmark kind or stage");
  }
  if (typeof netcard !== "boolean" || (netcard && (kind !== "full" || stage !== "mapped" || spec.library || spec.liberty))) {
    throw new Error("Netcard requires a flat mapped input with its own pin convention");
  }
  const design = parseVerilog(readFileSync(spec.file, "utf8"));
  const error = design.diagnostics?.find(item => item.severity === "error");
  if (error) throw new Error(`Verilog parse failed: ${error.code ?? error.message}`);
  const modules = new Map(design.modules.map(module => [module.name, module]));
  if (modules.size !== design.modules.length) throw new Error("Duplicate module definition");
  if (!modules.has(top)) throw new Error("Missing benchmark top module");
  if (kind === "full" && modules.size > 1 && modules.get(top).cells.some(cell => modules.has(cell.type))) {
    throw new Error("Full input still contains hierarchy");
  }
  let options = netcard ? netcardOptions(modules.get(top)) : stageOptions(spec);
  if (kind === "modules") options.moduleLibrary = design.modules;
  const names = kind === "full" ? [top] : [...modules.values()]
    .sort((a, b) => b.cells.length - a.cells.length || a.name.localeCompare(b.name)).map(module => module.name);
  return { names, build(name, mark) {
    if (!modules.has(name) || (kind === "full" && name !== top)) throw new Error("Missing or consumed benchmark module");
    mark?.("buildSchematicGraph", "enter");
    let raw = buildSchematicGraph(modules.get(name), options);
    mark?.("buildSchematicGraph", "leave", raw);
    const rawNodes = raw.nodes.length, rawEdges = raw.edges.length;
    // Drop the flat parser IR before the million-cell projection allocates its indexes.
    if (kind === "full") {
      modules.clear();
      options = null;
    }
    mark?.("applyWorkspaceGraphTransforms", "enter");
    const visible = applyWorkspaceGraphTransforms(raw);
    mark?.("applyWorkspaceGraphTransforms", "leave", visible);
    if (netcard) raw = visible;
    mark?.("projectNetlistBuses", "enter");
    const graph = projectNetlistBuses(visible, raw);
    mark?.("projectNetlistBuses", "leave", graph);
    return { graph, rawNodes, rawEdges };
  } };
}

export async function runProduct(graph, provider = DEFAULT_LAYOUT_PROVIDER_ID) {
  const selected = typeof provider === "string" ? await getProductLayoutProvider(provider) : provider;
  return layoutProductGraph(selected, graph, { strictRouting: true });
}

function verifyOwnership(graph, layout) {
  const nodes = new Set();
  for (const node of graph.nodes) nodes.add(node.id);
  for (const node of layout.nodes) {
    if (!nodes.delete(node.id)) throw new Error("Layout changed node identity");
    if (![node.x, node.y, node.width, node.height].every(Number.isFinite) || node.width < 0 || node.height < 0) {
      throw new Error("Invalid node geometry");
    }
  }
  const edges = new Map();
  for (const edge of graph.edges) edges.set(edge.id, edge);
  const fields = ["source", "target", "sourcePin", "targetPin", "net", "routingNet"];
  // Reuse the map for the wire audit. A numeric slot denotes an edge
  // already matched to the input, so a duplicate output ID cannot pass.
  for (let index = 0; index < layout.edges.length; index++) {
    const edge = layout.edges[index];
    const original = edges.get(edge.id);
    if (typeof original !== "object" || fields.some(key => original[key] !== edge[key])) {
      throw new Error("Layout changed edge identity or ownership");
    }
    edges.set(edge.id, index);
  }
  for (const route of layout.wireRoutes) {
    if (!Array.isArray(route.logicalEdgeIds) || !route.logicalEdgeIds.length) throw new Error("Empty physical wire membership");
    if (!Array.isArray(route.segments) || !Number.isSafeInteger(route.reachableTargetCount) ||
        route.segments.some(segment => segment.physicalOwner !== route.netGroupKey)) {
      throw new Error("Incomplete physical wire geometry or ownership");
    }
    for (const id of route.logicalEdgeIds) {
      const edge = layout.edges[edges.get(id)];
      if (!edge || getNetGroupKey(edge) !== route.netGroupKey) throw new Error("Invalid physical wire membership");
      edges.delete(id);
    }
  }
  if (edges.size) throw new Error("Missing physical wire membership");
}

// Same UTF-8 byte stream as the original mod.mjs: one JSON line per node,
// edge and wire, then one metadata line. In particular busProjection and
// signalConnections can exceed the string limit even without the geometry.
function fingerprint({ nodes, edges, wireRoutes, ...metadata }) {
  const hash = createHash("sha256");
  let buffer = "";
  function write(text) {
    buffer += text;
    if (buffer.length >= 65536) {
      hash.update(buffer);
      buffer = "";
    }
  }
  function quoted(text) {
    if (text.length <= 8192) return write(JSON.stringify(text));
    // Escaping can expand each code unit to six. Keep pairs intact so
    // JSON.stringify never escapes half of an otherwise valid surrogate pair.
    write('"');
    let start = 0;
    while (start < text.length) {
      let end = Math.min(start + 8192, text.length);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
      write(JSON.stringify(text.slice(start, end)).slice(1, -1));
      start = end;
    }
    write('"');
  }
  function json(value) {
    if (typeof value === "string") {
      quoted(value);
    } else if (!value || typeof value !== "object") {
      write(JSON.stringify(value) ?? "null");
    } else if (Array.isArray(value)) {
      write("[");
      for (let index = 0; index < value.length; index++) {
        if (index) write(",");
        json(value[index]);
      }
      write("]");
    } else {
      write("{");
      let first = true;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        const field = value[key];
        if (field === undefined || typeof field === "function" || typeof field === "symbol") continue;
        if (!first) write(",");
        first = false;
        quoted(key);
        write(":");
        json(field);
      }
      write("}");
    }
  }
  for (const rows of [nodes, edges, wireRoutes, [metadata]]) {
    for (const row of rows) {
      json(row);
      write("\n");
    }
  }
  return hash.update(buffer).digest("hex");
}

export function verifyProduct(graph, layout, provider = DEFAULT_LAYOUT_PROVIDER_ID) {
  const id = typeof provider === "string" ? provider : provider.id;
  if (!isLayoutProviderId(id) || layout.layoutProvider !== id) throw new Error("Unexpected layout provider");
  if (layout.layoutStatus !== "routed" || layout.layoutDiagnostics?.length ||
      layout.layoutDiagnosticsTruncated || layout.validationMetrics?.total) {
    throw new Error("Layout was not successfully routed");
  }
  if (layout.nodes.length !== graph.nodes.length || layout.edges.length !== graph.edges.length) {
    throw new Error("Layout changed node or edge count");
  }
  if (!Array.isArray(layout.wireRoutes) || !Number.isFinite(layout.width) || !Number.isFinite(layout.height)) {
    throw new Error("Incomplete layout geometry");
  }
  verifyOwnership(graph, layout);
  const violations = validateLayoutGraph(layout, {
    checkObstacles: true, checkOverlaps: true, checkBounds: true, maxViolations: 256
  });
  if (violations.length) throw new Error(`Invalid layout: ${violations[0].code}`);
  return fingerprint(layout);
}
