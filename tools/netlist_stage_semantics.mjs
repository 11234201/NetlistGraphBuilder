import assert from "node:assert/strict";
import { parseVerilog } from "../src/parser/verilogParser.js";
import { buildSchematicGraph } from "../src/netlist/graph.js";
import { createModuleConnectionResolver } from "../src/netlist/connection_resolver.js";
import { evaluateConstantExpression } from "../src/netlist/parameter_environment.js";
import { makeSignalLiteral, readSignalLiteralBit } from "../src/netlist/signal_literal.js";

// Development-only upstream adapter, independent of the JSON being checked.
// Interfaces are the Yosys 0.53 internal-cell interfaces (kernel/celltypes.h,
// techlibs/common/simlib.v). This does not claim native unconfigured support.
export function createYosysStageCellConfig() {
  const definitions = {}, cells = {};
  const define = (type, family, inputs, outputs = ["Y"]) => {
    definitions[type] = { id: `yosys053.${type.slice(1)}.v1`, source: "yosys-0.53-internal-cell-interface",
      family, provenance: "premapped", ports: [...inputs.map(name => ({ name, direction: "input", role: name === "S" ? "select" : "data" })),
        ...outputs.map(name => ({ name, direction: "output", role: "result" }))], checks: [] };
  };
  for (const family of ["ADD", "SUB", "MUL", "DIV", "MOD", "POW", "AND", "OR", "XOR", "XNOR", "LT", "LE", "GT", "GE", "EQ", "NE", "EQX", "NEX", "LOGIC_AND", "LOGIC_OR", "SHL", "SHR", "SSHL", "SSHR"]) define("$" + family.toLowerCase(), family, ["A", "B"]);
  for (const family of ["NEG", "POS", "NOT", "LOGIC_NOT", "REDUCE_AND", "REDUCE_OR", "REDUCE_XOR", "REDUCE_XNOR", "REDUCE_BOOL"]) define("$" + family.toLowerCase(), family, ["A"]);
  define("$mux", "MUX", ["A", "B", "S"]);
  // Complex coarse cells and state elements retain their explicit interface;
  // their detailed internal behavior is outside this connectivity oracle.
  const knownCell = (type, gateKind, inputs, outputs) => {
    cells[type] = { gateKind, pins: Object.fromEntries([...inputs.map(name => [name, "input"]), ...outputs.map(name => [name, "output"])]) };
  };
  knownCell("$pmux", "MACRO", ["A", "B", "S"], ["Y"]);
  knownCell("$macc", "MACRO", ["A", "B"], ["Y"]);
  knownCell("$macc_v2", "MACRO", ["A", "B", "C"], ["Y"]);
  knownCell("$alu", "MACRO", ["A", "B", "CI", "BI"], ["X", "Y", "CO"]);
  knownCell("$lcu", "MACRO", ["P", "G", "CI"], ["CO"]);
  knownCell("$fsm", "MACRO", ["CLK", "ARST", "CTRL_IN"], ["CTRL_OUT"]);
  for (const [type, controls] of [["$dff", []], ["$dffe", ["EN"]], ["$adff", ["ARST"]], ["$adffe", ["ARST", "EN"]],
    ["$sdff", ["SRST"]], ["$sdffe", ["SRST", "EN"]], ["$sdffce", ["SRST", "EN"]], ["$dffsr", ["SET", "CLR"]], ["$dffsre", ["SET", "CLR", "EN"]]]) {
    knownCell(type, "REGISTER", ["CLK", "D", ...controls], ["Q"]);
  }
  knownCell("$dlatch", "LATCH", ["EN", "D"], ["Q"]);
  knownCell("$adlatch", "LATCH", ["EN", "D", "ARST"], ["Q"]);
  knownCell("$dlatchsr", "LATCH", ["EN", "D", "SET", "CLR"], ["Q"]);
  return { kind: "netlist-cell-config", version: 1, cells, operatorProfiles: { definitions, namespaces: [] } };
}

// JSON bit IDs are the independent connectivity reference. Production code
// resolves the Verilog; test code only maps resolved references into that JSON.
export function verifyNetlistStageSemantics(source, oracle, options = {}) {
  const design = parseVerilog(source), top = options.top || "tc";
  assert.deepEqual(design.diagnostics || [], [], "Design parse diagnostics");
  const module = design.modules.find(item => item.name === top);
  assert.ok(module && oracle, `Missing top module ${top}`);
  assert.deepEqual(module.diagnostics, [], "Module parse diagnostics");
  assert.equal(module.alwaysBlocks?.length || 0, 0, "Stage export still contains processes");
  const before = structuredClone(design), resolver = createModuleConnectionResolver(module);
  const bits = sequence => sequenceBits(sequence, oracle);
  const portByName = new Map(module.ports.map(port => [port.name, port]));
  assert.deepEqual([...portByName.keys()].sort(), Object.keys(oracle.ports).sort(), "Top port names");
  let portBits = 0, pinBits = 0, pins = 0, assignBits = 0, parameters = 0;
  for (const [name, expected] of Object.entries(oracle.ports)) {
    const port = portByName.get(name), sequence = resolver.getPortSequence(port);
    assert.equal(port.direction, expected.direction, `${name} port direction`);
    assert.equal(sequence.width, expected.bits.length, `${name} port width`);
    assert.deepEqual(bits(sequence).toReversed(), expected.bits, `${name} port bit order`);
    portBits += expected.bits.length;
  }
  for (const declaration of module.nets) {
    if (declaration.declaredKind === "literal" || declaration.declaredKind === "implicit") continue;
    const expected = oracle.netnames[declaration.name];
    assert.ok(expected, `Declaration absent from JSON: ${declaration.name}`);
    const sequence = resolver.getExpressionSequence({ kind: "reference", name: declaration.name, rootName: declaration.name, escapedRoot: true });
    assert.equal(sequence.width, expected.bits.length, `${declaration.name} declaration width`);
    assert.equal(Boolean(declaration.signed), Boolean(expected.signed), `${declaration.name} declaration signedness`);
    if (declaration.range) {
      const offset = expected.offset || 0;
      assert.equal(declaration.range.msb, offset + (expected.upto ? 0 : expected.bits.length - 1), `${declaration.name} range left`);
      assert.equal(declaration.range.lsb, offset + (expected.upto ? expected.bits.length - 1 : 0), `${declaration.name} range right`);
    }
  }
  const actualCells = new Map(module.cells.map(cell => [cell.instance, cell]));
  assert.deepEqual([...actualCells.keys()].sort(), Object.keys(oracle.cells).sort(), "Cell instance names");
  for (const [name, expected] of Object.entries(oracle.cells)) {
    const cell = actualCells.get(name);
    assert.equal(cell.type, expected.type, `${name} cell type`);
    const overrides = cell.parameterOverrides?.entries || [];
    assert.deepEqual(overrides.map(item => item.name).sort(), Object.keys(expected.parameters || {}).sort(), `${name} parameter names`);
    for (const entry of overrides) {
      verifyParameter(entry.expression, expected.parameters[entry.name], `${name}.${entry.name}`);
      parameters++;
    }
    const actualPins = new Map(cell.pins.map(pin => [pin.pin, pin]));
    assert.deepEqual([...actualPins].filter(([,pin]) => resolver.getPinSequence(pin).width > 0).map(([name]) => name).sort(), Object.entries(expected.connections).filter(([,value]) => value.length).map(([pin]) => pin).sort(), `${name} pin names`);
    for (const [pinName, pin] of actualPins) assert.ok(Object.hasOwn(expected.connections, pinName) && resolver.getPinSequence(pin).width === expected.connections[pinName].length, `${name}.${pinName} extra or invalid empty pin`);
    for (const [pinName, expectedBits] of Object.entries(expected.connections)) {
      if (!expectedBits.length) continue;
      const sequence = resolver.getPinSequence(actualPins.get(pinName));
      assert.equal(sequence.width, expectedBits.length, `${name}.${pinName} pin width`);
      assert.deepEqual(bits(sequence).toReversed(), expectedBits, `${name}.${pinName} ordered connection bits`);
      pins++; pinBits += expectedBits.length;
    }
  }
  for (const assign of module.assigns) {
    const mapping = resolver.getAssignSequence(assign);
    assert.ok(mapping && !mapping.issue, `Unresolved alias: ${assign.lhs}`);
    for (const pair of mapping.connections) {
      assert.deepEqual(bits(pair.lhs), bits(pair.rhs), `${assign.lhs} alias bit mapping`);
      assignBits += pair.lhs.width;
    }
  }
  const graphs = {}, terminals = {};
  for (const connectionMode of ["bus", "bits"]) {
    const graph = buildSchematicGraph(module, { cellConfig: options.cellConfig, cellLibrary: options.cellLibrary, connectionMode });
    graphs[connectionMode] = graph;
    terminals[connectionMode] = verifyStageGraphSemantics(graph, module, oracle, options);
  }
  assert.deepEqual(terminals.bus, terminals.bits, "Bus/Bits physical terminal semantics differ");
  assert.deepEqual(design, before, "Semantic verification mutated source IR");
  return { design, module, graphs, metrics: { ports: portByName.size, portBits, cells: module.cells.length, pins, pinBits,
    assignBits, parameters, physicalTerminals: terminals.bus.length, operators: graphs.bus.nodes.filter(node => node.operatorInfo?.interfaceStatus === "verified").length } };
}

export function verifyStageGraphSemantics(graph, module, oracle, options = {}) {
  const nodes = new Map(graph.nodes.filter(node => node.kind === "cell").map(node => [node.ref.instance, node]));
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  assert.equal(nodes.size, module.cells.length, "Graph cell count");
  const expectedTerms = [];
  for (const [name, cell] of Object.entries(oracle.cells)) {
    const node = nodes.get(name);
    assert.ok(node, `Graph missing cell ${name}`);
    if (options.cellLibrary) {
      assert.ok(Object.hasOwn(options.cellLibrary.cells, cell.type), `${name} type absent from paired library`);
      assert.equal(node.inferenceSource, "library", `${name} paired library provenance`);
    }
    const profile = options.cellConfig?.operatorProfiles?.definitions?.[cell.type];
    if (options.cellConfig) assert.ok(profile || Object.hasOwn(options.cellConfig.cells || {}, cell.type), `${name} type absent from fixed upstream interfaces`);
    if (profile) {
      assert.equal(node.operatorInfo?.family, profile.family, `${name} operator family`);
      assert.equal(node.operatorInfo?.interfaceStatus, "verified", `${name} operator interface`);
      for (const port of node.operatorInfo.ports) assert.equal(port.actualWidth, cell.connections[port.name]?.length, `${name}.${port.name} displayed operator width`);
    }
    for (const [pin, values] of Object.entries(cell.connections)) {
      if (!values.length) continue;
      const direction = node.pinDirections[pin]?.direction;
      assert.equal(direction, cell.port_directions[pin], `${name}.${pin} graph pin direction`);
      for (const descriptor of node.portDescriptors.filter(port => port.rawPin === pin)) {
        if (descriptor.actualWidth !== undefined) assert.equal(descriptor.actualWidth, values.length, `${name}.${pin} displayed pin width`);
      }
      values.toReversed().forEach((bit, position) => {
        if (typeof bit === "number") for (const physicalDirection of direction === "inout" ? ["input", "output"] : [direction]) expectedTerms.push(term(physicalDirection, name, pin, position, bit));
      });
    }
  }
  for (const [name, port] of Object.entries(oracle.ports)) port.bits.toReversed().forEach((bit, position) => {
    if (typeof bit === "number") for (const direction of port.direction === "inout" ? ["input", "output"] : [port.direction === "input" ? "output" : "input"]) expectedTerms.push(term(direction, "$port:" + name, name, position, bit));
  });
  verifyDisplayEdges(graph, module, oracle);
  const facts = graph.signalConnections;
  if (!facts) {
    assert.ok(Object.values(oracle.netnames).every(net => net.bits.length === 1), "Vector graph lost connection facts");
    verifyScalarEdges(graph, oracle);
    return expectedTerms.sort();
  }
  assert.deepEqual(facts.diagnostics, [], "Graph connection fact diagnostics");
  const names = new Map(Object.entries(facts.signalIds).map(([name, id]) => [id, name]));
  const actualTerms = [];
  for (const [direction, records] of [["output", facts.drivers], ["input", facts.loads]]) for (const record of records) {
    const endpoint = record.endpoint;
    const node = byId.get(endpoint.nodeId);
    assert.ok(node, "Connection fact references a missing node");
    const name = names.get(record.signalId), step = record.left <= record.right ? 1 : -1;
    assert.ok(name, `Unknown signal ID ${record.signalId}`);
    for (const repeatOffset of repeatOffsets(endpoint.repeat)) for (let offset = 0; offset <= Math.abs(record.right - record.left); offset++) {
      const bit = oracleBit(oracle, name, record.left + offset * step);
      if (typeof bit === "number" && endpoint.kind === "cell") actualTerms.push(term(direction, node.ref.instance, endpoint.rawPin,
        endpoint.sequencePosition + offset + repeatOffset, bit));
      else if (typeof bit === "number" && (endpoint.kind === "input" || endpoint.kind === "output")) {
        const port = oracle.ports[endpoint.rawPin], index = record.left + offset * step - (port.offset || 0);
        const position = port.upto ? index : port.bits.length - 1 - index;
        actualTerms.push(term(direction, "$port:" + endpoint.rawPin, endpoint.rawPin, position, bit));
      }
    }
  }
  assert.deepEqual(actualTerms.sort(), expectedTerms.sort(), "Graph physical terminal bits differ from JSON");
  for (const alias of facts.aliases) {
    assert.deepEqual(rangeBits(alias.lhs), rangeBits(alias.rhs), "Graph alias maps different JSON bits");
  }
  for (const wire of facts.wiring) {
    assert.deepEqual(rangeBits(wire.lhs), sequenceBits(wire.rhs, oracle), "Graph wiring maps different JSON bits");
  }
  const resolver = createModuleConnectionResolver(module);
  const expectedAliasBits = module.assigns.reduce((sum, assign) => sum + resolver.getAssignSequence(assign).connections.reduce((count, pair) => count + pair.lhs.width, 0), 0);
  const actualAliasBits = [...facts.aliases, ...facts.wiring].reduce((sum, entry) => sum + Math.abs(entry.lhs.right - entry.lhs.left) + 1, 0);
  assert.equal(actualAliasBits, expectedAliasBits, "Graph lost alias/wiring positions");
  return actualTerms;

  function rangeBits(range) {
    const name = names.get(range.signalId), step = range.left <= range.right ? 1 : -1;
    assert.ok(name, `Unknown alias signal ID ${range.signalId}`);
    return Array.from({ length: Math.abs(range.right - range.left) + 1 }, (_, index) => oracleBit(oracle, name, range.left + index * step));
  }
}

// Check the graph actually sent to the canvas, including projection and layout.
// A Split/Join trunk repeats logical IDs for its own branch paths; ordinary
// projected edges must cover the full graph's physical connections exactly once.
export function verifyStageWorkspaceSemantics(workspace, module, oracle, options = {}) {
  const full = workspace.fullGraph, projected = workspace.sourceGraph;
  verifyStageGraphSemantics(full, module, oracle, options);
  const originalNodes = new Map(full.nodes.map(node => [node.id, node]));
  const originalEdges = new Map(full.edges.map(edge => [edge.id, edge]));
  const nodes = new Map(projected.nodes.map(node => [node.id, node]));
  const edges = new Map(projected.edges.map(edge => [edge.id, edge])), covered = new Set();
  const trunks = new Map(), branches = new Map();
  const tapPins = new Map(projected.nodes.filter(node => node.busAdapter).map(node => [node.id, new Set(node.busAdapter.taps.map(tap => tap.pin))]));
  const append = (map, key, edge) => { if (!map.has(key)) map.set(key, []); map.get(key).push(edge); };
  assert.equal(nodes.size, projected.nodes.length, "Duplicate projected node");
  assert.equal(edges.size, projected.edges.length, "Duplicate projected edge");
  const resolver = createModuleConnectionResolver(module);
  for (const node of projected.nodes) {
    if (node.kind === "cell") {
      const expected = oracle.cells[node.ref.instance];
      assert.ok(expected, "Projected cell absent from JSON");
      for (const port of node.operatorInfo?.ports || []) assert.equal(port.actualWidth, expected.connections[port.name]?.length, "Projected operator width differs");
      for (const descriptor of node.portDescriptors || []) {
        const raw = descriptor.rawPin || descriptor.pin;
        assert.equal(node.pinDirections[raw]?.direction, expected.port_directions[raw], "Projected pin direction differs");
        if (descriptor.actualWidth !== undefined) assert.equal(descriptor.actualWidth, expected.connections[raw]?.length, "Projected pin width differs");
        if (descriptor.busWidth !== undefined) assert.equal(descriptor.busWidth, terminalWidth(node, descriptor.pin), "Projected pin bus width differs");
      }
    } else if (["input", "output"].includes(node.kind) && node.busWidth !== undefined) {
      assert.equal(node.busWidth, terminalWidth(node, node.label), "Projected port bus width differs");
    }
  }
  for (const edge of projected.edges) {
    assert.ok(nodes.has(edge.source) && nodes.has(edge.target), "Projected edge references missing node");
    const ids = edge.logicalEdgeIds || [edge.id];
    assert.ok(ids.length && new Set(ids).size === ids.length, "Invalid projected logical edge IDs");
    for (const id of ids) assert.ok(originalEdges.has(id), `Unknown projected logical edge ${id}`);
    if (edge.busAdapterNodeId) {
      append(trunks, edge.busAdapterNodeId, edge);
      const adapter = nodes.get(edge.busAdapterNodeId), mapping = adapter?.busAdapter;
      assert.ok(mapping && ["split", "join"].includes(adapter.gateKind), "Invalid projected adapter trunk");
      const split = adapter.gateKind === "split";
      assert.equal(edge[split ? "source" : "target"], mapping.nodeId, "Adapter trunk lost physical terminal");
      assert.equal(edge[split ? "sourcePin" : "targetPin"], mapping.pin, "Adapter trunk lost physical pin");
      assert.equal(edge[split ? "target" : "source"], adapter.id, "Adapter trunk lost adapter");
      assert.equal(edge[split ? "targetPin" : "sourcePin"], mapping.commonPin, "Adapter trunk lost common pin");
      assert.equal(edge.busWidth, terminalWidth(nodes.get(mapping.nodeId), mapping.pin), "Adapter trunk width differs");
      continue;
    }
    for (const [nodeField, pinField] of [["source", "sourcePin"], ["target", "targetPin"]]) {
      if (nodes.get(edge[nodeField])?.busAdapter) append(branches, JSON.stringify([edge[nodeField], edge[pinField]]), edge);
    }
    for (const id of ids) {
      assert.ok(!covered.has(id), `Duplicate projected logical connection ${id}`);
      covered.add(id);
      const original = originalEdges.get(id);
      terminalMatches(edge.source, edge.sourcePin, original.source, original.sourcePin, true);
      terminalMatches(edge.target, edge.targetPin, original.target, original.targetPin, false);
      const declared = projected.busProjection?.displayEdgeIds[id];
      if (declared) assert.ok(declared.includes(edge.id), "Bus projection lost logical edge mapping");
    }
    const width = ids.reduce((sum, id) => sum + (originalEdges.get(id).busWidth || originalEdges.get(id).signalSpan?.width || 1), 0);
    if (edge.busWidth !== undefined) assert.equal(edge.busWidth, width, "Projected edge bus width differs");
    if (edge.signalSpan) assert.equal(edge.signalSpan.width, width, "Projected edge signal width differs");
  }
  assert.deepEqual([...covered].sort(), [...originalEdges.keys()].sort(), "Projection lost physical connections");
  for (const node of projected.nodes.filter(node => node.busAdapter)) {
    const nodeTrunks = trunks.get(node.id) || [];
    assert.equal(nodeTrunks.length, 1, "Adapter must have exactly one trunk");
    const branchIds = [];
    for (const tap of node.busAdapter.taps) {
      const tapBranches = branches.get(JSON.stringify([node.id, tap.pin])) || [];
      if (tap.net === null) assert.equal(tapBranches.length, 0, "Unused adapter tap gained a branch");
      else assert.ok(tapBranches.length > 0, "Adapter tap lost branch");
      for (const branch of tapBranches) branchIds.push(...(branch.logicalEdgeIds || [branch.id]));
    }
    assert.deepEqual([...nodeTrunks[0].logicalEdgeIds].sort(), branchIds.sort(), "Adapter trunk/branch logical coverage differs");
  }
  assert.deepEqual(snapshot(workspace.graph), snapshot(projected), "Workspace changed projected connection semantics");

  function terminalWidth(node, pin) {
    assert.ok(node, "Missing projected terminal");
    const originals = (node.logicalNodeIds || [node.id]).map(id => originalNodes.get(id));
    assert.ok(originals.every(Boolean), "Projected terminal lost original node");
    if (node.kind === "cell") {
      const original = originals[0], descriptor = node.portDescriptors.find(item => item.pin === pin);
      const names = descriptor?.logicalPins || [pin];
      return names.reduce((sum, name) => {
        const endpoint = original.pinEndpoints?.find(item => item.pin === name);
        if (endpoint) return sum + (endpoint.connectionRepetitions || []).reduce((width, repeat) => width * repeat.count, endpoint.width);
        const raw = original.portDescriptors.find(item => item.pin === name)?.rawPin || name;
        const actual = original.ref.pins.find(item => item.pin === raw);
        assert.ok(actual, "Projected terminal lost source pin");
        return sum + resolver.getPinSequence(actual).width;
      }, 0);
    }
    return originals.reduce((sum, original) => {
      if (original.signalFragment) {
        const range = pin === "I" ? original.signalFragment.driverRange : original.signalFragment;
        return sum + Math.abs(range.right - range.left) + 1;
      }
      if (original.signalJoin) return sum + (pin === "Z" ? original.signalJoin.width
        : original.signalJoin.connections.find(connection => connection.inputPin === pin)?.width || 0);
      if (original.kind === "assign") {
        const connection = original.assignConnections.find(pair => pair.inputPin === pin || pair.outputPin === pin);
        assert.ok(connection, "Projected alias terminal missing");
        return sum + (connection.inputPin === pin ? connection.rhs.width : connection.lhs.width);
      }
      if (original.kind === "constant") return sum + (original.ref.literalSequence || makeSignalLiteral(original.ref.name)).width;
      return sum + (original.ref.width || 1);
    }, 0);
  }
  function terminalMatches(nodeId, pin, expectedId, expectedPin, output) {
    const node = nodes.get(nodeId);
    if (node?.busAdapter) {
      assert.equal(node.gateKind, output ? "split" : "join", "Projected adapter direction differs");
      assert.ok(tapPins.get(node.id).has(pin), "Unknown adapter tap");
      return terminalMatches(node.busAdapter.nodeId, node.busAdapter.pin, expectedId, expectedPin, output);
    }
    assert.ok((node.logicalNodeIds || [nodeId]).includes(expectedId), "Projected edge physical node differs");
    if (["input", "output"].includes(node.kind)) assert.equal(pin, node.label, "Projected port pin differs");
    else {
      const descriptor = node.portDescriptors?.find(item => item.pin === pin);
      assert.ok((descriptor?.logicalPins || [pin]).includes(expectedPin), "Projected edge physical pin differs");
    }
  }
}

function snapshot(graph) {
  const sort = rows => rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    nodes: sort(graph.nodes.map(node => ({ id: node.id, kind: node.kind, busWidth: node.busWidth,
      descriptors: node.portDescriptors && sort(node.portDescriptors.map(({ pin, rawPin, direction, actualWidth, formalWidth, busWidth, logicalPins }) =>
        ({ pin, rawPin, direction, actualWidth, formalWidth, busWidth, logicalPins }))), directions: node.pinDirections, adapter: node.busAdapter,
      operator: node.operatorInfo && { family: node.operatorInfo.family, interfaceStatus: node.operatorInfo.interfaceStatus,
        ports: node.operatorInfo.ports.map(({ name, actualWidth, formalWidth }) => ({ name, actualWidth, formalWidth })) } }))),
    edges: sort(graph.edges.map(({ id, source, target, sourcePin, targetPin, busWidth, logicalEdgeIds, busAdapterNodeId, signalSpan }) =>
      ({ id, source, target, sourcePin, targetPin, busWidth, logicalEdgeIds: logicalEdgeIds?.toSorted(), busAdapterNodeId, signalSpan })))
  };
}

function repeatOffsets(repeat) {
  let offsets = [0];
  for (const dimension of repeat ? [repeat, ...(repeat.nested || [])] : []) {
    assert.ok(Number.isSafeInteger(dimension.count) && dimension.count > 0 && Number.isSafeInteger(dimension.width) && dimension.width > 0, "Invalid repeated terminal");
    assert.ok(offsets.length * dimension.count <= 1_000_000, "Test repeated terminal expansion exceeds one million copies");
    offsets = offsets.flatMap(offset => Array.from({ length: dimension.count }, (_, copy) => offset + copy * dimension.width));
  }
  return offsets;
}

function verifyDisplayEdges(graph, module, oracle) {
  const byId = new Map(graph.nodes.map(node => [node.id, node])), incoming = new Set();
  const resolver = createModuleConnectionResolver(module), endpointMaps = new Map();
  const signalNames = new Map(Object.entries(graph.signalConnections?.signalIds || {}).map(([name,id]) => [id,name]));
  for (const node of graph.nodes) if (node.kind === "cell") {
    const endpoints = node.pinEndpoints || node.ref.pins.map(pin => ({ ...resolver.getPinSequence(pin), pin: pin.pinDisplayName || pin.pin, rawPin: pin.pin }));
    endpointMaps.set(node.id, new Map(endpoints.map(endpoint => [endpoint.pin, endpoint])));
  }
  for (const edge of graph.edges) {
    const source = byId.get(edge.source), target = byId.get(edge.target);
    assert.ok(source && target, "Display edge references a missing node");
    const sourceBits = terminalBits(source, edge.sourcePin, true), targetBits = terminalBits(target, edge.targetPin, false);
    assert.deepEqual(sourceBits, targetBits, `Display edge connects different physical bits: ${edge.id}`);
    incoming.add(JSON.stringify([target.id, edge.targetPin]));
  }
  for (const node of graph.nodes) {
    if (node.kind === "output") assert.ok(incoming.has(JSON.stringify([node.id, node.ref.displayName || node.label])), `Output port missing display edge ${node.id}`);
    if (node.kind !== "cell") continue;
    for (const [pin, endpoint] of endpointMaps.get(node.id)) {
      const direction = node.pinDirections[endpoint.rawPin || pin]?.direction;
      if (direction === "input" && endpoint.width) assert.ok(incoming.has(JSON.stringify([node.id, pin])), `Cell input missing display edge ${node.ref.instance}.${pin}`);
    }
  }
  function terminalBits(node, pin, output) {
    if (node.kind === "cell") {
      const endpoint = endpointMaps.get(node.id).get(pin);
      assert.ok(endpoint, `Missing physical endpoint ${node.ref.instance}.${pin}`);
      const direction = node.pinDirections[endpoint.rawPin || pin]?.direction;
      assert.ok((output ? ["output", "inout"] : ["input", "inout"]).includes(direction), `Invalid display edge direction ${node.ref.instance}.${pin}`);
      return sequenceBits(endpoint, oracle);
    }
    if (node.kind === "input" || node.kind === "output") return sequenceBits(node.ref, oracle);
    if (node.kind === "constant") return sequenceBits(node.ref.literalSequence || makeSignalLiteral(node.ref.name), oracle);
    if (node.kind === "assign") {
      const connection = node.assignConnections.find(pair => (output ? pair.outputPin : pair.inputPin) === pin);
      assert.ok(connection && !connection.unresolved, `Unresolved alias display endpoint ${node.id}.${pin}`);
      return sequenceBits(output ? connection.lhs : connection.rhs, oracle);
    }
    if (node.kind === "wiring" && node.signalFragment) {
      const selected = output ? node.signalFragment : node.signalFragment.driverRange;
      return signalRangeBits(selected);
    }
    if (node.kind === "wiring" && node.signalJoin) {
      const selected = output ? node.signalJoin : node.signalJoin.connections.find(connection => connection.inputPin === pin);
      assert.ok(selected, "Missing join physical endpoint");
      return signalRangeBits(selected);
    }
    assert.fail(`Unexpected display endpoint ${node.kind}: ${node.id}`);
  }
  function signalRangeBits(range) {
    const name = range.rootName || signalNames.get(range.signalId);
    assert.ok(name, "Missing compact signal identity");
    const step = range.left <= range.right ? 1 : -1;
    return Array.from({ length: Math.abs(range.right - range.left) + 1 }, (_, index) => oracleBit(oracle, name, range.left + index * step));
  }
}

function term(direction, instance, pin, position, bit) { return JSON.stringify([direction, instance, pin, position, bit]); }

function oracleBit(oracle, name, index) {
  const net = oracle.netnames[name] || oracle.ports[name];
  assert.ok(net, `Resolved reference absent from JSON: ${name}`);
  const offset = net.offset || 0, ordinal = index - offset;
  const position = net.upto ? net.bits.length - 1 - ordinal : ordinal;
  assert.ok(position >= 0 && position < net.bits.length, `Resolved bit outside JSON range: ${name}[${index}]`);
  return net.bits[position];
}

function sequenceBits(sequence, oracle) {
  assert.ok(sequence && Number.isSafeInteger(sequence.width) && sequence.width >= 0 && !sequence.reason, "Unresolved signal sequence");
  assert.ok(sequence.width <= 1_000_000, "Test bit expansion exceeds one million bits");
  if (!sequence.kind && sequence.literal) return sequenceBits(makeSignalLiteral(sequence.name), oracle);
  if (sequence.kind === "reference" || !sequence.kind && sequence.rootName) {
    const left = sequence.bitIndex ?? sequence.left ?? (oracle.netnames[sequence.rootName]?.offset || 0);
    const right = sequence.bitIndex ?? sequence.right ?? left, step = left <= right ? 1 : -1;
    return Array.from({ length: sequence.width }, (_, index) => oracleBit(oracle, sequence.rootName, left + index * step));
  }
  if (sequence.kind === "literal") return Array.from({ length: sequence.width }, (_, index) => readSignalLiteralBit(sequence, index));
  if (sequence.kind === "fill") return Array(sequence.width).fill(sequence.digits);
  if (sequence.kind === "concat") return sequence.items.flatMap(item => sequenceBits(item, oracle));
  if (sequence.kind === "repeat") return Array.from({ length: sequence.count }, () => sequenceBits(sequence.item, oracle)).flat();
  if (sequence.kind === "slice") return sequenceBits(sequence.item, oracle).slice(sequence.start, sequence.start + sequence.width);
  if (sequence.kind === "empty") return [];
  assert.fail(`Unsupported resolved sequence ${sequence.kind}`);
}

function verifyParameter(expression, expected, label) {
  if (/^[01]+$/.test(expected) && expected.length <= 53) {
    const actual = evaluateConstantExpression(expression);
    assert.equal(actual.status, "known", `${label} parameter resolution`);
    assert.equal(BigInt.asUintN(expected.length, BigInt(actual.value)), BigInt("0b" + expected), `${label} parameter value`);
    return;
  }
  // Wide configuration strings and four-state reset values are compared at
  // their original bit width without converting through a JS Number.
  const raw = expression?.text;
  const literal = raw && /^(\d+)'([sS])?([bBhH])([0-9a-fA-FxzXZ_]+)$/.exec(raw);
  assert.ok(literal, `${label} parameter literal unsupported`);
  const digits = literal[4].replaceAll("_", "").toLowerCase();
  const binary = literal[3].toLowerCase() === "b" ? digits : [...digits].map(digit => /[xz]/.test(digit) ? digit.repeat(4) : parseInt(digit, 16).toString(2).padStart(4, "0")).join("");
  assert.equal(binary.padStart(Number(literal[1]), /^[xz]/.test(binary) ? binary[0] : "0").slice(-Number(literal[1])), expected, `${label} parameter bits`);
}

function verifyScalarEdges(graph, oracle) {
  const byId = new Map(graph.nodes.map(node => [node.id, node])), incoming = new Set();
  for (const edge of graph.edges) {
    const from = byId.get(edge.source), to = byId.get(edge.target);
    if (to?.kind === "cell") incoming.add(JSON.stringify([to.ref.instance, edge.targetPin]));
    if (from?.kind === "cell" && to?.kind === "cell") {
      assert.deepEqual(oracle.cells[from.ref.instance].connections[edge.sourcePin], oracle.cells[to.ref.instance].connections[edge.targetPin], "Scalar edge bit mismatch");
    }
  }
  for (const [name, cell] of Object.entries(oracle.cells)) for (const [pin, values] of Object.entries(cell.connections)) {
    if (values.length && cell.port_directions[pin] === "input") assert.ok(incoming.has(JSON.stringify([name, pin])), `Missing scalar input edge ${name}.${pin}`);
  }
}
