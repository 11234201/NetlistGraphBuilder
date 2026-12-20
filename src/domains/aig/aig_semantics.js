import { AIG_IMPORT_LIMITS, aigError, requireAig } from "./aig_diagnostics.js";

export function adaptAbcDot(source, options = {}) {
  const context = { ...options, format: "abc-dot" };
  const nodes = [];
  const byId = new Map();
  const helpers = new Set();
  const outputs = [];
  let labelBudget = AIG_IMPORT_LIMITS.sourceCharacters;
  for (const record of source.nodes) {
    const attributes = record.attributes;
    const shape = attributes.shape || "ellipse";
    if (shape === "plaintext") { helpers.add(record.id); continue; }
    const label = decodeLabel(record, labelBudget, context);
    labelBudget -= label.length;
    let kind = { triangle: "pi", invtriangle: "po", ellipse: "and" }[shape];
    if (shape === "box" && /^(?:Const)?[01]$/.test(label.trim())) kind = "constant";
    requireAig(Boolean(kind), `Unsupported ABC AIG node shape '${shape}' at ${record.id}`, context, record);
    const node = { id: record.id, kind, label, fanins: [], line: record.line, column: record.column };
    if (kind === "constant") node.value = Number(label.trim().at(-1));
    byId.set(node.id, node);
    nodes.push(node);
  }
  for (const edge of source.edges) {
    const styles = (edge.attributes.style || "solid").split(",").map((value) => value.trim());
    if (styles.includes("invis")) continue;
    requireAig(!helpers.has(edge.tail) && !helpers.has(edge.head), "Visible edge touches an ABC layout helper", context, edge);
    requireAig(edge.attributes.dir === "back", "Expected ABC AIG edge dir=back (consumer to fanin)", context, edge);
    requireAig(styles.length === 1 && ["solid", "dotted"].includes(styles[0]), "ABC AIG edges require solid or dotted polarity", context, edge);
    const consumer = byId.get(edge.tail);
    const driver = byId.get(edge.head);
    requireAig(consumer && driver, "Undefined ABC AIG edge endpoint", context, edge);
    requireAig(driver.kind !== "po", `Output '${driver.label}' cannot drive logic`, context, edge);
    consumer.fanins.push({ source: driver.id, inverted: styles[0] === "dotted", line: edge.line, column: edge.column });
  }
  for (const node of nodes) {
    const expected = { pi: 0, constant: 0, and: 2, po: 1 }[node.kind];
    requireAig(node.fanins.length === expected, `${node.id}: expected ${expected} fanin slot(s), found ${node.fanins.length}`, context, node);
    if (node.kind === "po") outputs.push({ id: node.id, label: node.label, ...node.fanins[0],
      inputPosition: { line: node.fanins[0].line, column: node.fanins[0].column }, line: node.line, column: node.column });
  }
  checkNames(nodes.filter((node) => node.kind === "pi").map((node) => ({ name: node.label, ...node })), "input", context);
  checkNames(outputs.map((output) => ({ ...output, name: output.label })), "output", context);
  requireAig(outputs.length > 0, "An AIG must declare at least one output", context);
  return { name: source.name, format: "abc-dot", nodes: nodes.filter((node) => node.kind !== "po"), outputs };
}

export function adaptAndNotBlif(source, options = {}) {
  const context = { ...options, format: "blif" };
  const nodes = [];
  const inputs = [];
  const outputs = [];
  const drivers = new Set();
  let name = "";
  let ended = false;
  let sawInputs = false;
  let sawOutputs = false;
  for (const declaration of source.declarations) {
    const args = declaration.arguments;
    const command = declaration.directive;
    requireAig(!ended, "BLIF content after .end is not supported", context, declaration);
    requireAig(name || command === ".model", "BLIF must begin with .model", context, declaration);
    if (command === ".model") {
      requireAig(!name && args.length === 1, "Expected one flat BLIF .model", context, declaration);
      name = args[0];
    } else if (command === ".inputs" || command === ".outputs") {
      if (command === ".inputs") sawInputs = true; else sawOutputs = true;
      const ports = command === ".inputs" ? inputs : outputs;
      requireAig(nodes.length + inputs.length + outputs.length + args.length <= AIG_IMPORT_LIMITS.objects,
        `BLIF object count exceeds the ${AIG_IMPORT_LIMITS.objects}-object import limit`, context, declaration, "blif.object-limit");
      for (const [index, label] of args.entries()) {
        const { line, column } = declaration.argumentPositions?.[index] || declaration;
        ports.push({ name: label, label, id: label, line, column });
      }
    } else if (command === ".names") {
      const id = args.at(-1);
      const location = { line: declaration.line, column: declaration.column, id, inputCount: Math.max(0, args.length - 1) };
      requireAig(args.length >= 1 && args.length <= 3, "BLIF .names requires zero, one or two inputs", context, location, "blif.input-count");
      const definition = declaration.argumentPositions?.at(-1) || declaration;
      requireAig(!drivers.has(id), `Multiple BLIF drivers for '${id}'`, context, { ...location,
        line: definition.line, column: definition.column }, "blif.multiple-drivers");
      drivers.add(id);
      const record = { id, label: id, line: definition.line, column: definition.column };
      const declaredInputs = args.slice(0, -1);
      const { literals = [], ...gate } = classifyCover(declaration, context, location);
      const fanin = (source, inverted, slot) => {
        const { line, column } = declaration.argumentPositions?.[slot] || record;
        return { source, inverted, line, column };
      };
      if (gate.kind === "parity") {
        // Spaces cannot occur inside a BLIF name token. Both terms are symmetric
        // in their operands, including after source input/cover permutation.
        const terms = [false, true].map((inverted) => {
          const termId = `XOR ${Number(inverted)} ${id}`;
          nodes.push({ ...record, id: termId, label: termId, generatedFor: id, kind: "and",
            fanins: declaredInputs.map((source, slot) => fanin(source, inverted, slot)) });
          return fanin(termId, true);
        });
        nodes.push({ ...record, kind: "and", outputInverted: gate.outputInverted, fanins: terms });
      } else {
        nodes.push({ ...record, ...gate, declaredInputs, inputPositions: declaration.argumentPositions,
          fanins: literals.map(({ slot, inverted }) => fanin(declaredInputs[slot], inverted, slot)) });
      }
      requireAig(nodes.length + inputs.length + outputs.length <= AIG_IMPORT_LIMITS.objects,
        `BLIF object count exceeds the ${AIG_IMPORT_LIMITS.objects}-object import limit`, context, location, "blif.object-limit");
    } else if (command === ".end") {
      requireAig(args.length === 0, "Unexpected arguments after .end", context, declaration);
      ended = true;
    } else requireAig(false, `Unsupported BLIF directive '${command}'`, context, declaration, "blif.directive");
  }
  requireAig(name && ended, "BLIF requires .model and .end", context);
  requireAig(sawInputs && sawOutputs && outputs.length > 0, "BLIF requires explicit .inputs (possibly empty) and nonempty .outputs", context);
  checkNames(inputs, "input", context);
  checkNames(outputs, "output", context);
  for (const input of inputs) {
    requireAig(!drivers.has(input.name), `BLIF input '${input.name}' also has a driver`, context, input);
    nodes.push({ id: input.name, kind: "pi", label: input.name, fanins: [], line: input.line, column: input.column });
  }
  return { name, format: "blif", nodes, outputs: outputs.map((output) => ({ ...output, source: output.name, inverted: false })) };
}

// There are only 2, 4 and 16 Boolean functions for the supported arities.
// A cube mask has one bit per matching input assignment. Build the small
// tables once, keeping source positions and validation local to each row.
const covers = [0, 1, 2].map(size => {
  const assignments = Array.from({ length: 1 << size }, (_, bits) =>
    Array.from({ length: size }, (_, slot) => (bits >> (size - slot - 1)) & 1));
  const masks = new Map();
  for (const [bit, inputs] of assignments.entries()) {
    let patterns = [""];
    for (const input of inputs) patterns = patterns.flatMap(prefix => [prefix + input, prefix + "-"]);
    for (const cube of patterns) masks.set(cube, (masks.get(cube) || 0) | (1 << bit));
  }
  const gates = Array.from({ length: 1 << assignments.length }, (_, mask) =>
    classifyFunction(size, assignments, assignments.map((_, bit) => (mask >> bit) & 1)));
  return { masks, gates };
});

function classifyCover(declaration, context, location) {
  const size = declaration.arguments.length - 1;
  const { masks, gates } = covers[size];
  let mask = 0, phase;
  for (const row of declaration.rows) {
    const rowLocation = { ...location, line: row.line, column: row.column };
    requireAig(row.fields.length === (size ? 2 : 1), "Invalid BLIF cover row", context, rowLocation, "blif.cover-row");
    const cube = size ? row.fields[0] : "";
    const output = row.fields.at(-1);
    const bits = masks.get(cube);
    requireAig(bits && /^[01]$/.test(output), "Invalid BLIF cube or output value", context, rowLocation, "blif.cover-value");
    requireAig(phase === undefined || phase === Number(output), "Mixed ON/OFF BLIF covers are unsupported", context, rowLocation, "blif.cover-phase");
    mask |= bits;
    phase = Number(output);
  }
  return gates[phase === 0 ? (gates.length - 1) ^ mask : mask];
}

function classifyFunction(size, assignments, values) {
  if (values.every((value) => value === values[0])) return { kind: "constant", value: values[0] };
  for (let slot = 0; slot < size; slot++) for (const inverted of [false, true]) {
    if (values.every((value, index) => value === (assignments[index][slot] ^ Number(inverted)))) return { kind: "alias", literals: [{ slot, inverted }] };
  }
  if (size === 2) for (const outputInverted of [false, true]) for (const first of [false, true]) for (const second of [false, true]) {
    if (values.every((value, index) => value === (((assignments[index][0] ^ Number(first)) & (assignments[index][1] ^ Number(second))) ^ Number(outputInverted)))) {
      return { kind: "and", outputInverted, literals: [{ slot: 0, inverted: first }, { slot: 1, inverted: second }] };
    }
  }
  // After constants, literals and single ANDs, only XOR and XNOR remain.
  return { kind: "parity", outputInverted: values[0] === 1 };
}

function checkNames(ports, kind, context) {
  const names = new Set();
  for (const port of ports) {
    requireAig(!names.has(port.name), `Duplicate ${kind} name '${port.name}'`, context, port);
    names.add(port.name);
  }
}

// A default label applies to every node and each \N inserts the entire ID.
// Charge expanded characters before joining fragments. Periodic joins keep
// even a field consisting entirely of short escapes from growing a huge array.
function decodeLabel(record, remaining, context) {
  const { id, attributes: { label } } = record;
  function charge(count) {
    remaining -= count;
    if (remaining < 0) throw aigError("Expanded DOT labels exceed the AIG source character limit", context,
      { line: record.line, column: record.column, id: id.slice(0, 150) }, "aig.dot-label-limit");
  }
  if (label === undefined || !label.includes("\\")) {
    const value = label ?? id;
    charge(value.length);
    return value;
  }
  const chunks = [], parts = [];
  let start = 0;
  for (const match of label.matchAll(/\\([Nnlr\\])/g)) {
    const replacement = match[1] === "N" ? id : match[1] === "\\" ? "\\" : "\n";
    charge(match.index - start + replacement.length);
    parts.push(label.slice(start, match.index), replacement);
    start = match.index + match[0].length;
    if (parts.length === 8192) {
      chunks.push(parts.join(""));
      parts.length = 0;
    }
  }
  charge(label.length - start);
  parts.push(label.slice(start));
  chunks.push(parts.join(""));
  return chunks.join("");
}
