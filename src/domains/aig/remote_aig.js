import { defaultAigNormalizationVersion } from "../../contracts/aig_identity.js";
import { adoptWorkerSnapshot } from "../../foundation/immutable_snapshot.js";
import { AIG_IMPORT_LIMITS, aigError } from "./aig_diagnostics.js";

// A source can be copied when its Level changes. Only an adopted model,
// with its original identity, can bypass the local text parser.
const adopted = new WeakMap();
const list = Array.isArray;
const string = value => typeof value === "string";
const count = (n, limit = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= 0 && n <= limit;
const located = item => count(item?.line) && item.line > 0 && count(item.column) && item.column > 0;
const record = item => item && typeof item === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(item));
const shape = (item, keys) => record(item) && Object.keys(item).every(key => keys.includes(key));

function check(ok, file) {
  if (!ok) throw aigError("Invalid server AIG or Level result", file, {}, "aig.invalid-source");
}

export function preparedAigModel(kind, input) {
  if (!Object.hasOwn(input, "parsed") && !Object.hasOwn(input, "serverRef")) return null;
  const original = adopted.get(input.parsed);
  check(original?.kind === kind && original.name === input.name && original.size === input.size &&
    original.identity === input.identity && original.serverRef === input.serverRef && !Object.hasOwn(input, "text"), input);
  return input.parsed;
}

function* validateLevels({ format, rows }, file) {
  const ci = format === "ci";
  check((ci || format === "level") && list(rows) && rows.length && (!ci || rows.length <= AIG_IMPORT_LIMITS.objects), file);
  let header, line = 0, fields = 0;
  for (const row of rows) {
    check(located(row) && row.line > line && row.line <= file.size, file);
    line = row.line;
    if (ci) {
      check(shape(row, ["ci", "newCiLv", "line", "column", "levelColumn", "fields"]) && string(row.ci) && row.ci &&
        count(row.newCiLv) && count(row.levelColumn) && row.levelColumn > 0 && list(row.fields) && row.fields.length >= 2, file);
      if (!header) {
        header = row.fields.map(field => field?.name);
        fields = header.length;
        check(header[0] === "ci" && header.includes("newCiLv") && new Set(header).size === header.length, file);
      }
      check(row.fields.length === header.length && fields + header.length <= AIG_IMPORT_LIMITS.tokens, file);
      for (const [index, field] of row.fields.entries()) {
        check(shape(field, ["name", "value"]) && field.name === header[index] && string(field.name) && field.name.trim() &&
          string(field.value), file);
        if (!index) check(field.value === row.ci || field.value.trim() === row.ci, file);
        if (field.name === "newCiLv") check(/^\+?\d+$/.test(field.value.trim()) && Number(field.value) === row.newCiLv, file);
        if (++fields % 256 === 0) yield;
      }
    } else {
      check(shape(row, ["line", "column", "inputOnly", "kind", "metrics", "point"]) && string(row.point) && row.point &&
        typeof row.inputOnly === "boolean" && row.inputOnly === rows[0].inputOnly &&
        [null, "pi", "po", "and", "constant"].includes(row.kind) && shape(row.metrics, ["at", "rt", "slack"]) &&
        Object.keys(row.metrics).length && Object.values(row.metrics).every(Number.isSafeInteger) &&
        (row.metrics.at === undefined || row.metrics.at >= 0) &&
        (!row.inputOnly || row.kind === "pi" && count(row.metrics.at) && Object.keys(row.metrics).length === 1), file);
      if (++fields % 256 === 0) yield;
    }
  }
}

function* validateSource(source, file) {
  const max = AIG_IMPORT_LIMITS.objects;
  let work = 0;
  if (source.format === "abc-dot") {
    check(shape(source, ["format", "name", "nodes", "edges"]) && string(source.name) &&
      list(source.nodes) && source.nodes.length <= max && list(source.edges) && source.edges.length <= 3 * max, file);
    for (const group of [source.nodes, source.edges]) for (const item of group) {
      check(located(item) && record(item.attributes) && Object.values(item.attributes).every(string) &&
        (group === source.nodes ? shape(item, ["id", "attributes", "line", "column"]) && string(item.id)
          : shape(item, ["tail", "head", "attributes", "line", "column"]) && string(item.tail) && string(item.head)), file);
      if (++work % 256 === 0) yield;
    }
    return;
  }
  check(shape(source, ["format", "declarations", "mappingCandidates"]) && list(source.declarations) &&
    source.declarations.length <= max && source.declarations[0]?.directive === ".model" &&
    source.declarations.at(-1)?.directive === ".end" && list(source.mappingCandidates) && source.mappingCandidates.length <= max, file);
  for (const row of source.mappingCandidates) {
    check(shape(row, ["signalId", "name", "line", "column"]) && located(row) && string(row.signalId) && string(row.name), file);
    if (++work % 256 === 0) yield;
  }
  for (const item of source.declarations) {
    check(shape(item, ["directive", "arguments", "argumentPositions", "rows", "line", "column"]) &&
      located(item) && [".model", ".inputs", ".outputs", ".names", ".end"].includes(item.directive) &&
      list(item.arguments) && list(item.argumentPositions) && item.arguments.length === item.argumentPositions.length &&
      item.arguments.length <= max && list(item.rows), file);
    for (const [i, arg] of item.arguments.entries()) {
      const position = item.argumentPositions[i];
      check(string(arg) && shape(position, ["line", "column"]) && located(position), file);
      if (++work % 256 === 0) yield;
    }
    for (const row of item.rows) {
      check(shape(row, ["fields", "line", "column", "repeat"]) && located(row) && list(row.fields) && row.fields.every(string) &&
        (row.repeat === undefined || count(row.repeat, file.size)), file);
      if (++work % 256 === 0) yield;
    }
    if (++work % 256 === 0) yield;
  }
}

function* validateGraph(imported, file) {
  const { source, model, analysis, format } = imported;
  const max = AIG_IMPORT_LIMITS.objects;
  const counts = { pi: 0, and: 0, po: 0, constant: 0, edges: 0, invertedEdges: 0 };
  check(shape(imported, ["source", "model", "analysis", "format", "name"]) && imported.name === file.name &&
    ["abc-dot", "blif"].includes(format) && source?.format === format &&
    shape(model, ["normalizationVersion", "nodes", "edges", "provenance", "nameMappings", "mappingWarnings"]) &&
    model.normalizationVersion === defaultAigNormalizationVersion(format) &&
    list(model.nodes) && model.nodes.length <= max && list(model.edges) && model.edges.length <= 2 * max &&
    list(model.provenance) && model.provenance.length <= max &&
    shape(analysis, ["counts", "criticalNodes", "criticalEdges", "depth", "incoming", "outgoing", "fanout"]) &&
    shape(analysis.counts, Object.keys(counts)) && list(analysis.criticalNodes) && list(analysis.criticalEdges) &&
    [analysis.incoming, analysis.outgoing, analysis.fanout].every(map => record(map) && Object.keys(map).length === model.nodes.length), file);
  yield* validateSource(source, file);
  const nodes = new Map(), mappings = new Set();
  let depth = 0, work = 0, criticalNodes = 0, criticalEdges = 0;
  for (const node of model.nodes) {
    check(shape(node, ["id", "label", "kind", "level", "sourceRefs", "nameMappings", "primaryNameMapping"]) &&
      string(node.id) && !nodes.has(node.id) && ["pi", "po", "and", "constant"].includes(node.kind) &&
      (node.kind === "po" ? /^po\d+$/ : /^n\d+$/).test(node.id) &&
      string(node.label) && count(node.level, max) && list(node.sourceRefs) && node.sourceRefs.length &&
      list(analysis.incoming?.[node.id]) && list(analysis.outgoing?.[node.id]) &&
      analysis.fanout?.[node.id] === analysis.outgoing[node.id].length, file);
    counts[node.kind]++;
    nodes.set(node.id, { node, inputs: 0, outputs: 0, level: 0, order: nodes.size });
    if (node.id === analysis.criticalNodes[criticalNodes]) criticalNodes++;
    if (node.kind === "po") depth = Math.max(depth, node.level);
    for (const ref of node.sourceRefs) {
      check(shape(ref, ["id", "label", "line", "column", "inverted", "alias", "generatedFor"]) &&
        string(ref.id) && string(ref.label) && located(ref) && typeof ref.inverted === "boolean" &&
        (ref.alias === undefined || ref.alias === true) && (ref.generatedFor === undefined || string(ref.generatedFor)), file);
      if (++work % 256 === 0) yield;
    }
    check(node.primaryNameMapping === undefined || node.primaryNameMapping === node.nameMappings?.[0], file);
    if (node.nameMappings) {
      check(list(node.nameMappings) && node.nameMappings.length, file);
      for (const row of node.nameMappings) {
        check(row?.nodeId === node.id && !mappings.has(row), file);
        mappings.add(row);
        if (++work % 256 === 0) yield;
      }
    }
  }
  for (const ref of model.provenance) {
    check(shape(ref, ["id", "nodeId", "inverted", "label", "line", "column"]) && string(ref.id) && string(ref.label) &&
      (ref.nodeId === null || nodes.has(ref.nodeId)) && typeof ref.inverted === "boolean" && located(ref), file);
    if (++work % 256 === 0) yield;
  }
  check(model.nameMappings === undefined || list(model.nameMappings) && model.nameMappings.length <= 2 * max, file);
  for (const row of model.nameMappings || []) {
    check(shape(row, ["name", "signalId", "nodeId", "usage", "inverted", "conflict", "line", "column"]) &&
      string(row.name) && string(row.signalId) && located(row) && (row.nodeId === null || mappings.delete(row)) &&
      typeof row.inverted === "boolean" && typeof row.conflict === "boolean" && ["driver", "output", "unknown"].includes(row.usage), file);
    if (++work % 256 === 0) yield;
  }
  const warnings = model.mappingWarnings;
  if (warnings !== undefined) check(shape(warnings, ["conflictCount", "unknownCount", "samples"]) &&
    count(warnings.conflictCount, max) && count(warnings.unknownCount, max) && list(warnings.samples) && warnings.samples.length <= 8 &&
    warnings.samples.every(item => shape(item, ["signalId", "reason", "line"]) && string(item.signalId) && count(item.line) &&
      ["conflicting-names", "unknown-signal"].includes(item.reason)), file);
  check(mappings.size === 0 && analysis.depth === depth, file);
  for (const edge of model.edges) {
    const from = nodes.get(edge?.source), target = nodes.get(edge?.target);
    const ref = edge?.sourceRefs?.[0];
    check(shape(edge, ["id", "source", "target", "slot", "inverted", "sourceRefs"]) && from && target &&
      from.order < target.order && from.node.kind !== "po" && typeof edge.inverted === "boolean" &&
      edge.slot === target.inputs && edge.id === edge.target + ":" + edge.slot &&
      list(edge.sourceRefs) && edge.sourceRefs.length === 1 && located(ref) &&
      shape(ref, ["id", "targetId", "slot", "sourceInverted", "line", "column", "generatedFor", "inverted"]) &&
      string(ref.id) && string(ref.targetId) && count(ref.slot, 1) && typeof ref.sourceInverted === "boolean" &&
      (ref.generatedFor === undefined || string(ref.generatedFor)) && ref.inverted === edge.inverted &&
      analysis.incoming[edge.target][edge.slot] === edge.id && analysis.outgoing[edge.source][from.outputs] === edge.id, file);
    if (edge.id === analysis.criticalEdges[criticalEdges]) criticalEdges++;
    counts.edges++;
    if (edge.inverted) counts.invertedEdges++;
    from.outputs++;
    target.inputs++;
    target.level = Math.max(target.level, from.node.level + Number(target.node.kind === "and"));
    if (++work % 256 === 0) yield;
  }
  check(counts.po && criticalNodes === analysis.criticalNodes.length && criticalEdges === analysis.criticalEdges.length &&
    Object.keys(counts).every(kind => counts[kind] === analysis.counts[kind]), file);
  for (const { node, inputs, outputs, level } of nodes.values()) {
    check(inputs === (node.kind === "and" ? 2 : Number(node.kind === "po")) && node.level === level &&
      analysis.incoming[node.id].length === inputs && outputs === analysis.fanout[node.id], file);
    if (++work % 256 === 0) yield;
  }
}

export async function prepareRemoteAig(kind, model, { name, size, serverRef, signal, execute }) {
  signal?.throwIfAborted();
  check(["aig", "level"].includes(kind) && shape(model, ["name", "size", "identity", "parsed"]) &&
    model.name === name && string(name) && name && !/[/\\\0\r\n]/.test(name) && name !== "." && name !== ".." &&
    count(size) && count(model.size, size) && model.size > 0 &&
    model.size <= AIG_IMPORT_LIMITS.sourceCharacters && record(model.parsed) &&
    shape(model.identity, ["name", "size", "fingerprint"]) && model.identity.name === name && model.identity.size === model.size &&
    string(model.identity.fingerprint) && /^fnv1a32:[a-f0-9]{8}$/.test(model.identity.fingerprint) &&
    string(serverRef) && /^[a-zA-Z0-9_-]{16,128}$/.test(serverRef), { name });
  if (kind === "level") check(shape(model.parsed, ["format", "rows"]), model);
  const steps = kind === "aig" ? validateGraph(model.parsed, model) : validateLevels(model.parsed, model);
  if (execute) await execute(steps, { signal });
  else while (!steps.next().done) signal?.throwIfAborted();
  const source = await adoptWorkerSnapshot({ ...model, serverRef }, { signal });
  adopted.set(source.parsed, { kind, name, serverRef, size: source.size, identity: source.identity });
  return source;
}
