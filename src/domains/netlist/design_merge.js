import { createDocumentEnvelope, normalizeSourceInput } from "../../contracts/document.js";
import { immutableSnapshot } from "../../foundation/immutable_snapshot.js";
import { parseVerilog } from "../../parser/verilogParser.js";

export const NETLIST_DOMAIN_ID = "netlist";
const documentSources = new WeakMap();
const sourceRecords = new WeakSet();

function stripDirectory(name) {
  const text = String(name || "").trim();
  if (!text) return "";
  const parts = text.split(/[\\/]/);
  return parts[parts.length - 1] || text;
}

function makeSourceLabels(entries) {
  const used = new Set();
  const byBase = new Map();
  return entries.map((entry, index) => {
    const base = stripDirectory(entry?.name) || `design-${index + 1}.v`;
    const counter = byBase.get(base) || { count: 0, nextSuffix: 2 };
    counter.count += 1;
    // Persisted module and occurrence IDs use the original per-basename numbering.
    const moduleKeyLabel = counter.count === 1 ? base : `${base} (${counter.count})`;
    let label = base;
    while (used.has(label)) {
      label = `${base} (${counter.nextSuffix})`;
      counter.nextSuffix += 1;
    }
    used.add(label);
    byBase.set(base, counter);
    return { label, moduleKeyLabel };
  });
}

function makeUniqueModuleName(baseName, sourceLabel, usedNames, nextSuffix) {
  const candidate = `${baseName} [${sourceLabel}]`;
  if (!usedNames.has(candidate)) return candidate;
  let suffix = nextSuffix.get(candidate) || 2;
  while (usedNames.has(`${candidate} #${suffix}`)) suffix += 1;
  nextSuffix.set(candidate, suffix + 1);
  return `${candidate} #${suffix}`;
}

export function formatMergedSourceLabel(sourceEntries = []) {
  return formatSourceLabels(makeSourceLabels(sourceEntries));
}

function formatSourceLabels(labels) {
  if (labels.length === 0) return "Verilog";
  if (labels.length === 1) return labels[0].label;
  if (labels.length === 2) return `${labels[0].label} + ${labels[1].label}`;
  return `${labels[0].label} + ${labels.length - 1} files`;
}

function invalidSource() {
  throw Object.assign(new TypeError("Invalid structural Verilog file model"), { code: "netlist.invalid-source" });
}

// The stored size follows the existing text document contract (UTF-16 units).
// A parsed entry is authoritative. Never reopen its file or fall back to text.
export function parseNetlistSource(entry, parse = parseVerilog, errorLabel = "") {
  if (sourceRecords.has(entry)) return entry;
  if (!entry || typeof entry !== "object") invalidSource();
  const name = String(entry.name || "Verilog"), mediaType = String(entry.mediaType || "text/plain");
  let parsed, size;
  if (Object.hasOwn(entry, "parsed")) {
    ({ parsed, size } = entry);
  } else {
    const input = normalizeSourceInput(entry);
    if (input.kind !== "text") throw new Error("Structural Verilog input must be text");
    size = input.text.length;
    parsed = parse(input.text);
  }
  if (!Number.isSafeInteger(size) || size < 0 || !Array.isArray(parsed?.modules) ||
      !Array.isArray(parsed.diagnostics) || Object.keys(parsed).some(key => key !== "modules" && key !== "diagnostics"))
    invalidSource();
  if (!parsed.modules.length) throw new Error("No module declarations found" + (errorLabel ? " in " + errorLabel : ""));
  for (const module of parsed.modules) {
    if (typeof module?.name !== "string" || !module.name || typeof module.displayName !== "string" ||
        Object.hasOwn(module, "sourceFile") || Object.hasOwn(module, "originalName") ||
        ![module.ports, module.portOrder, module.nets, module.cells, module.assigns, module.alwaysBlocks, module.diagnostics]
          .every(Array.isArray)) invalidSource();
  }
  const source = immutableSnapshot({ name, mediaType, size, parsed });
  sourceRecords.add(source);
  return source;
}

// The association is private to this document. Cross-worker callers return
// sources explicitly alongside the envelope, never as session or model fields.
export function readNetlistSources(document) {
  return documentSources.get(document) || null;
}

// Only a completed local import or adopted Worker reply owns frozen records.
export function retainNetlistSources(document, sources) {
  if (!Object.isFrozen(document) || !Object.isFrozen(sources)) invalidSource();
  documentSources.set(document, sources);
}

function assemble(sources, labels, context) {
  const single = sources.length === 1;
  const counts = new Map();
  let size = 0;
  for (const source of sources) {
    size += source.size;
    if (!Number.isSafeInteger(size)) invalidSource();
    for (const { name } of source.parsed.modules) counts.set(name, (counts.get(name) || 0) + 1);
  }
  // A single file reserves unique names before assigning #N suffixes.
  // Multi-file keys retain the historical per-basename numbering.
  const used = new Set(), nextSuffix = new Map();
  if (single) for (const [name, count] of counts) if (count === 1) used.add(name);
  const modules = [], diagnostics = [];
  for (const [index, { parsed }] of sources.entries()) {
    const { label, moduleKeyLabel } = labels[index];
    for (const diag of parsed.diagnostics) {
      diagnostics.push(single ? diag : { ...diag, sourceFile: diag.sourceFile || label });
    }
    for (const module of parsed.modules) {
      const { name: originalName, displayName = originalName } = module;
      if (single && counts.get(originalName) === 1) {
        modules.push(module);
        continue;
      }
      const candidate = { ...module, originalName };
      if (single) {
        let suffix = nextSuffix.get(originalName) || 1;
        while (used.has(`${originalName} #${suffix}`)) suffix++;
        nextSuffix.set(originalName, suffix + 1);
        candidate.name = `${originalName} #${suffix}`;
        candidate.displayName = `${displayName} #${suffix}`;
      } else {
        candidate.sourceFile = label;
        if (counts.get(originalName) > 1 || used.has(originalName)) {
          candidate.name = makeUniqueModuleName(originalName, moduleKeyLabel, used, nextSuffix);
          candidate.displayName = `${displayName} [${label}]`;
        }
      }
      used.add(candidate.name);
      modules.push(candidate);
    }
  }
  const name = formatSourceLabels(labels);
  const documentEnvelope = createDocumentEnvelope({
    documentId: context.documentId || `netlist:${encodeURIComponent(name)}`,
    domainId: NETLIST_DOMAIN_ID,
    sourceRevision: context.sourceRevision || 1,
    source: { name, kind: "text", mediaType: single ? sources[0].mediaType : "text/plain", size },
    model: { modules, diagnostics },
    diagnostics
  });
  retainNetlistSources(documentEnvelope, Object.freeze(sources));
  return { documentEnvelope, sources };
}

// DomainFeature.importSource keeps the supplied label, including directories.
export function importSingleNetlistSource(input, context = {}, parse) {
  const source = parseNetlistSource(input && Object.hasOwn(input, "parsed") ? input : normalizeSourceInput(input), parse);
  return assemble([source], [{ label: source.name }], context).documentEnvelope;
}

export function prepareNetlistSources(sourceEntries = [], context = {}, parse) {
  const entries = Array.isArray(sourceEntries) ? sourceEntries : [sourceEntries];
  if (!entries.length) throw new Error("At least one structural Verilog source is required");
  const labels = makeSourceLabels(entries.map(entry => ({ name: entry?.name || "Verilog" })));
  const sources = entries.map((entry, i) => parseNetlistSource(entry, parse, entries.length > 1 ? labels[i].label : ""));
  return assemble(sources, labels, context);
}

export function mergeNetlistSources(sourceEntries, context, parse) {
  return prepareNetlistSources(sourceEntries, context, parse).documentEnvelope;
}
