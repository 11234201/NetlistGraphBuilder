import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { simplifyFanoutWithHubs } from "../../src/analysis/fanoutHub.js";
import { normalizeGraphAliases } from "../../src/analysis/aliasNormalizer.js";
import { inferCellKind, inferPinDirection } from "../../src/infer/defaultCellRules.js";
import { ensureFallbackCellPinDirections } from "../../src/infer/defaultCellRules.js";
import { createLayoutGolden } from "../../src/domains/netlist/layout_golden.js";
import { DEFAULT_LAYOUT_POLICY } from "../../src/layout/layoutPolicy.js";
import { analyzeLayoutQuality } from "../../src/layout/layoutQuality.js";
import { validateLayoutGraph } from "../../src/layout/layoutValidator.js";
import { layoutGraph } from "../support/active_layout.js";
import { applyPositionedOverrides } from "../../src/layout/positionedRouting.js";
import { snapNodePosition, snapToGrid } from "../../src/layout/snap.js";
import { buildSchematicGraph } from "../../src/netlist/graph.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { renderSchematicSvg } from "../../src/domains/netlist/netlist_scene.js";
import { selectWorkspaceGraphView } from "../../src/app/graphWorkspace.js";
import { createStandaloneSvg } from "../../src/render/svgExport.js";
import { annotateGraphTiming } from "../../src/timing/timingAnnotation.js";
import { parseTimingLog } from "../../src/timing/timingParser.js";

const fixtureUrl = new URL("../fixtures/two_equivalent_style_modules.v", import.meta.url);
const hierarchicalFixtureUrl = new URL("../../examples/hierarchical_escaped_compare.v", import.meta.url);
const vectorHierarchyUrl = new URL("../../examples/multibit.v", import.meta.url);

test("cell inference maps generic gate cores and aliases", () => {
  assert.equal(inferCellKind("ND3X2_DEMO").kind, "nand");
  assert.equal(inferCellKind("NR2X1_DEMO").kind, "nor");
  assert.equal(inferCellKind("CKINVX8_DEMO").kind, "inv");
  assert.equal(inferCellKind("XNR2X2_DEMO").kind, "xnor");
  assert.equal(inferCellKind("MUX2X1").kind, "mux");
  assert.equal(inferCellKind("DFFR_X1").kind, "dff");
  assert.equal(inferCellKind("SDFFRS_X2").kind, "dff");
  assert.equal(inferCellKind("UNKNOWN_CELL").kind, "blackbox");
  assert.deepEqual(inferPinDirection("S", "MUX2X1"), {
    direction: "input",
    source: "cell-rule",
    role: "select",
    side: "left"
  });
});

test("unknown cell fallback guarantees input and output after inference", () => {
  const inferred = {
    B: inferPinDirection("B", "MYSTERY"),
    A: inferPinDirection("A", "MYSTERY")
  };
  const guaranteed = ensureFallbackCellPinDirections(inferred);

  assert.equal(guaranteed.A.direction, "input");
  assert.equal(guaranteed.B.direction, "output");
  assert.equal(guaranteed.B.source, "fallback-guarantee");
  assert.equal(inferred.B.direction, "input");
});

test("unknown cell fallback preserves a determined output rule", () => {
  const guaranteed = ensureFallbackCellPinDirections({
    Q: { direction: "output", source: "rule" },
    Z: { direction: "output", source: "rule" }
  });

  assert.equal(guaranteed.Q.direction, "output");
  assert.equal(guaranteed.Z.direction, "output");
  assert.equal(guaranteed.Q.source, "rule");
});

test("a gate candidate with no compatible output remains an unknown boundary", () => {
  const source = "module m(a,b); input a; output b; BUF u0 (.A(a), .B(b)); endmodule";
  const graph = buildSchematicGraph(parseVerilog(source).modules[0]);
  const cell = graph.nodes.find((node) => node.id === "cell:u0");

  assert.equal(cell.inferenceSource, "unknown");
  assert.equal(cell.gateKind, "blackbox");
  assert.equal(cell.namingInference.interface, "incompatible");
  assert.equal(cell.pinDirections.A.direction, "input");
  assert.equal(cell.pinDirections.B.direction, "output");
  assert.equal(cell.pinDirections.B.source, "fallback-guarantee");
});

test("mapped resettable flip-flops render as dff cells", () => {
  const source = `
    module dff_case(input clk, input rst_n, input d, output q);
      DFFR_X1 u_reg (.CK(clk), .D(d), .Q(q), .RN(rst_n));
    endmodule
  `;
  const graph = buildSchematicGraph(parseVerilog(source).modules[0]);
  const dff = graph.nodes.find((node) => node.id === "cell:u_reg");

  assert.equal(dff.gateKind, "dff");
  assert.equal(dff.inferenceSource, "builtin");
  assert.equal(dff.pinDirections.Q.direction, "output");
  assert.equal(dff.pinDirections.CK.direction, "input");
  assert.equal(dff.pinDirections.RN.direction, "input");
});

test("active layout bounds geometry when a sequential graph contains a large feedback cycle", async () => {
  const cellCount = 600;
  const nodes = Array.from({ length: cellCount }, (_, index) => ({
    id: `cell:u${index}`,
    kind: "cell",
    label: `u${index}`,
    gateKind: "buffer",
    pinDirections: { A: { direction: "input" }, Z: { direction: "output" } },
    portDescriptors: testPortDescriptors({ A: { direction: "input" }, Z: { direction: "output" } }),
    ref: { pins: [{ pin: "A", net: `n${index}` }, { pin: "Z", net: `n${index + 1}` }] }
  }));
  const edges = nodes.map((node, index) => ({
    id: `e${index}`,
    source: node.id,
    target: nodes[(index + 1) % cellCount].id,
    sourcePin: "Z",
    targetPin: "A",
    net: `n${index}`,
    label: `n${index}`
  }));

  const positioned = (await layoutGraph({
    moduleName: "feedback",
    moduleDisplayName: "feedback",
    nodes,
    edges,
    diagnostics: [],
    stats: { ports: 0, nets: cellCount, cells: cellCount, assigns: 0 }
  }));

  assert.equal(positioned.nodes.length, cellCount);
  assert.equal(positioned.validationMetrics.total, 0);
  assert.ok(positioned.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y)));
  assert.ok(positioned.width < cellCount * 1000);
});

test("large render plans index wire bridge detection without a threshold cliff", () => {
  const edges = Array.from({ length: 1201 }, (_, index) => ({
    id: `e${index}`,
    net: `n${index}`,
    label: `n${index}`,
    points: [{ x: 0, y: index }, { x: 100, y: index }],
    labelPoint: { x: 50, y: index },
    labelAnchor: "start"
  }));
  const svg = renderSchematicSvg({
    moduleDisplayName: "large",
    width: 100,
    height: 1201,
    nodes: [],
    edges
  });

  assert.doesNotMatch(svg, /wire-bridge/);
  assert.match(svg, /data-edge-id="e1200"/);
});

test("graph and svg render fixture module", async () => {
  const source = await readFile(fixtureUrl, "utf8");
  const design = parseVerilog(source);
  const graph = buildSchematicGraph(design.modules[0], { builtinCellRecognition: false });
  const laidOut = (await layoutGraph(graph));
  const svg = renderSchematicSvg(laidOut, { presentationPolicy: { gateSymbolMode: "rectangle" } });

  assert.ok(graph.nodes.some((node) => node.gateKind === "nand"));
  assert.ok(graph.nodes.some((node) => node.gateKind === "xor"));
  assert.ok(graph.edges.some((edge) => edge.label === "y"));
  assert.match(svg, /<svg class="schematic-svg"/);
  assert.match(svg, /u_join/);
  assert.match(svg, /class="node-meta"/);
});

test("hierarchical node names use only the leaf on canvas while preserving the full label", () => {
  const fullName = "\\stage/data";
  const nodes = [
    { id: "input:h", kind: "input", label: fullName, x: 10, y: 10, width: 120, height: 28 },
    { id: "cell:h", kind: "cell", label: fullName, gateKind: "buffer", x: 180, y: 10, width: 128, height: 72, ports: [] },
    { id: "output:h", kind: "output", label: fullName, x: 360, y: 10, width: 120, height: 36 }
  ];
  const svg = renderSchematicSvg({ moduleDisplayName: "m", width: 520, height: 140, nodes, edges: [] });

  assert.equal(nodes[0].label, fullName);
  assert.equal(svg.match(/>data<\/text>/g)?.length, 3);
  assert.equal(svg.match(/data-label="\\stage\/data"/g)?.length, 3);
  assert.doesNotMatch(svg, /class="node-label"[^>]*>\\stage\/data/);
});

test("whole and focused boundary names are marked as port labels without promoting cell details", () => {
  const label = 'data<&"[7:0]';
  const kinds = ["input", "output", "focus-input", "focus-output", "cell", "implicit", "constant"];
  const nodes = kinds.map((kind, index) => ({
    id: `${kind}:data`, kind, label, gateKind: "buffer", x: index * 180, y: 10, width: 140, height: 72,
    ports: [], busWidth: 8, timing: { slack: -0.1, badge: { label: "slack -0.1" } }
  }));
  const before = structuredClone(nodes);
  const svg = renderSchematicSvg({ moduleDisplayName: "ports", width: 1300, height: 140, nodes, edges: [] });

  for (const kind of kinds) {
    const group = svg.match(new RegExp(`<g\\b[^>]*data-node-id="${kind}:data"[^>]*>([\\s\\S]*?)</g>`))?.[1];
    assert.ok(group, kind);
    assert.match(group, /class="node-label(?: port-label(?: port-label-with-badge)?)?"[^>]*>data&lt;&amp;"\[7:0\]<\/text>/);
    assert.equal(/class="node-label port-label port-label-with-badge"/.test(group), kinds.indexOf(kind) < 4, kind);
  }
  assert.deepEqual(nodes, before);
});

test("standalone SVG export embeds namespace and schematic styles", () => {
  const exported = createStandaloneSvg('<svg class="schematic-svg" viewBox="0 0 10 10"><g></g></svg>');

  assert.match(exported, /^<\?xml version="1\.0"/);
  assert.match(exported, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(exported, /<style>[\s\S]*\.wire/);
  assert.match(exported, /<g><\/g><\/svg>$/);
});

test("cell metadata reports type, instance, output nets, and fanout", () => {
  const source = "module m(a,y1,y2); input a; output y1; output y2; wire n; BUF u0 (.A(a), .Z(n)); BUF u1 (.A(n), .Z(y1)); BUF u2 (.A(n), .Z(y2)); endmodule";
  const graph = buildSchematicGraph(parseVerilog(source).modules[0]);
  const node = graph.nodes.find((item) => item.id === "cell:u0");

  assert.deepEqual(node.metadata, {
    cellType: "BUF",
    instance: "u0",
    outputNets: ["n"],
    fanout: 2
  });
  assert.equal(node.metadataText, "BUF | n | fo 2");
});

test("visible timing badges suppress compact cell metadata", () => {
  const node = {
    id: "cell:u0",
    kind: "cell",
    gateKind: "buf",
    label: "u0",
    title: "BUF",
    subtitle: "BUFX1",
    metadataText: "BUFX1 | y | fo 1",
    x: 20,
    y: 20,
    width: 120,
    height: 72,
    ports: [],
    timing: {
      worstSlack: -0.1,
      badgePosition: "bottom-right",
      badges: [{ pin: "Z", metric: "slack", value: -0.1 }]
    }
  };
  const svg = renderSchematicSvg({ moduleDisplayName: "m", width: 180, height: 120, nodes: [node], edges: [] });

  assert.match(svg, /timing-badge/);
  assert.doesNotMatch(svg, /class="node-meta"/);
  assert.match(svg, /BUFX1 \| y \| fo 1/);
});

test("all fixture modules can be converted to renderable graphs", async () => {
  const source = await readFile(fixtureUrl, "utf8");
  const design = parseVerilog(source);

  for (const module of design.modules) {
    const graph = buildSchematicGraph(module, { builtinCellRecognition: false });
    const laidOut = (await layoutGraph(graph));
    const svg = renderSchematicSvg(laidOut);

    assert.ok(graph.nodes.length > 0, `${module.name} should have graph nodes`);
    assert.ok(graph.edges.length > 0, `${module.name} should have graph edges`);
    assert.match(svg, /<svg class="schematic-svg"/);
  }
});

test("cell input edges connect to distinct pin positions", async () => {
  const source = await readFile(fixtureUrl, "utf8");
  const design = parseVerilog(source);
  const graph = buildSchematicGraph(design.modules[0], { builtinCellRecognition: false });
  const laidOut = (await layoutGraph(graph));
  const nandInputs = laidOut.edges.filter((edge) => edge.target === "cell:u_join");
  const targetYs = new Set(nandInputs.map((edge) => edge.points.at(-1).y));
  const nandOutput = laidOut.edges.find((edge) => edge.source === "cell:u_join");
  const nandNode = laidOut.nodes.find((node) => node.id === "cell:u_join");

  assert.equal(nandInputs.length, 3);
  assert.equal(targetYs.size, 3);
  assert.equal(nandOutput.points[0].x, nandNode.x + nandNode.width + 10);
});

test("active layout separates tall disconnected cells without shrinking their pin geometry", async () => {
  const pins = ["A1", "A2", "A3", "A4", "A5"].map((pin) => ({ pin, net: pin }));
  const graph = {
    moduleName: "dense",
    moduleDisplayName: "dense",
    nodes: Array.from({ length: 8 }, (_, index) => ({
      id: `cell:u${index}`,
      kind: "cell",
      label: `u${index}`,
      order: index,
      ref: { pins: [...pins, { pin: "ZN", net: `n${index}` }] },
      pinDirections: {
        A1: { direction: "input" }, A2: { direction: "input" },
        A3: { direction: "input" }, A4: { direction: "input" },
        A5: { direction: "input" }, ZN: { direction: "output" }
      },
      portDescriptors: testPortDescriptors({
        A1: { direction: "input" }, A2: { direction: "input" },
        A3: { direction: "input" }, A4: { direction: "input" },
        A5: { direction: "input" }, ZN: { direction: "output" }
      })
    })),
    edges: [],
    diagnostics: [],
    stats: { ports: 0, nets: 8, cells: 8, assigns: 0 }
  };

  const laidOut = (await layoutGraph(graph));
  assert.equal(overlappingNodes(laidOut).length, 0);
  assert.equal(laidOut.nodes.length, graph.nodes.length);
});

test("fixture input edges stay clear of intermediate cells", async () => {
  const source = await readFile(fixtureUrl, "utf8");
  const design = parseVerilog(source);
  const graph = buildSchematicGraph(design.modules[0], { builtinCellRecognition: false });
  const laidOut = (await layoutGraph(graph));
  const inputEdges = laidOut.edges.filter((edge) => laidOut.nodes.find((node) => node.id === edge.source)?.kind === "input");

  assert.ok(inputEdges.length >= 2);
  assert.equal(edgesCrossingNonEndpoints({ ...laidOut, edges: inputEdges }).length, 0);
});

test("focused boundary output routes around visible cells and ports", async () => {
  const source = await readFile(hierarchicalFixtureUrl, "utf8");
  const design = parseVerilog(source);
  const module = design.modules.find((item) =>
    item.name === "logic/branch"
  );
  const graph = selectWorkspaceGraphView(
    buildSchematicGraph(module, { builtinCellRecognition: false, moduleLibrary: design.modules }),
    {
      viewMode: "focused",
      rootNodeIds: ["cell:stage_result"],
      faninDepth: 2,
      fanoutDepth: 2
    }
  );
  const laidOut = (await layoutGraph(graph));

  assert.equal(validateLayoutGraph(laidOut).length, 0);
  assert.equal(overlappingNodes(laidOut).length, 0);
});

test("localized input remains separate from an unconnected input", async () => {
  const source = "module m(clk,data_in,y); input clk,data_in; output y; " +
    "BUF u0 (.A(data_in),.Z(y)); endmodule";
  const graph = (await layoutGraph(buildSchematicGraph(parseVerilog(source).modules[0], { builtinCellRecognition: false })));

  assert.equal(overlappingNodes(graph).length, 0);
});

test("cell spacing changes preserve node and route separation", async () => {
  const source = await readFile(vectorHierarchyUrl, "utf8");
  const design = parseVerilog(source);
  const module = design.modules.find((item) => item.name === "packed_pipeline");
  const graph = buildSchematicGraph(module, { builtinCellRecognition: false, moduleLibrary: design.modules });

  for (const cellSpacing of [4, 32, 320]) {
    const laidOut = (await layoutGraph(graph, { layoutPolicy: { spacing: { cellSpacing } } }));
    assert.deepEqual(validateLayoutGraph(laidOut, { checkBounds: true }), []);
    assert.equal(overlappingNodes(laidOut).length, 0);
  }
});







test("fixture input a does not route through intermediate cells", async () => {
  const source = await readFile(fixtureUrl, "utf8");
  const design = parseVerilog(source);
  const graph = buildSchematicGraph(design.modules[0], { builtinCellRecognition: false });
  const laidOut = (await layoutGraph(graph));
  const edge = laidOut.edges.find(
    (candidate) => candidate.label === "a" && candidate.target === "cell:u_join"
  );

  assert.equal(edge.routeStatus, "routed");
  assert.equal(edgesCrossingNonEndpoints({ ...laidOut, edges: [edge] }).length, 0);
});

test("moved input to the right of a target cell routes around the cell body", async () => {
  const graph = createRoutingTestGraph();
  const base = (await layoutGraph(graph));
  const source = base.nodes.find((node) => node.id === "input:a");
  const target = base.nodes.find((node) => node.id === "cell:u0");
  const targetPinY = target.y + target.ports.find((port) => port.pin === "A").y;
  const sourcePinOffsetY = source.ports[0].y;
  const adjusted = (await layoutGraph(graph, {
    nodePositions: {
      [source.id]: {
        x: Math.max(...base.nodes.map((node) => node.x + node.width)) + 120,
        y: targetPinY - sourcePinOffsetY
      }
    }
  }));
  const edge = adjusted.edges.find((candidate) => candidate.id === "edge:n0");
  const adjustedTarget = adjusted.nodes.find((node) => node.id === edge.target);
  const targetPoint = edge.points.at(-1);
  const previousPoint = edge.points.at(-2);

  assert.equal(edge.routeStatus, "routed");
  assert.deepEqual(validateLayoutGraph(adjusted), []);
  assert.equal(targetPoint.x, adjustedTarget.x);
  assert.ok(previousPoint.x < targetPoint.x);
});

test("adjusted layout routes every wire around non-endpoint cells", async () => {
  const graph = createRoutingTestGraph();
  const base = (await layoutGraph(graph));
  const source = base.nodes.find((node) => node.id === "input:a");
  const middle = base.nodes.find((node) => node.id === "cell:u0");
  const target = base.nodes.find((node) => node.id === "cell:u1");
  const adjusted = (await layoutGraph(graph, {
    nodePositions: {
      [middle.id]: {
        x: source.x + 260,
        y: 0
      },
      [target.id]: {
        x: target.x,
        y: target.y + 96
      }
    }
  }));

  assert.equal(edgesCrossingNonEndpoints(adjusted).length, 0);
});



test("wire labels are placed near target pins", async () => {
  const graph = createRoutingTestGraph();
  const laidOut = (await layoutGraph(graph));
  const edge = laidOut.edges.find((candidate) => candidate.id === "edge:n1");
  const target = laidOut.nodes.find((node) => node.id === edge.target);
  const targetPoint = edge.points.at(-1);
  assert.equal(edge.labelAnchor, "middle");
  assert.ok(edge.labelPoint.x < target.x);
  assert.ok(Math.abs(edge.labelPoint.y - targetPoint.y) <= 8);
  assert.ok(targetPoint.x - edge.labelPoint.x <= 110);
});

test("snap helpers align to grid and connected pin y", async () => {
  const graph = createRoutingTestGraph();
  const laidOut = (await layoutGraph(graph));
  const source = laidOut.nodes.find((node) => node.id === "input:a");
  const target = laidOut.nodes.find((node) => node.id === "cell:u1");
  const sourcePinY = source.y + source.ports[0].y;
  const targetPinOffset = target.ports.find((port) => port.pin === "A").y;
  const candidate = {
    x: target.x + 3,
    y: sourcePinY - targetPinOffset + 7
  };
  const snapped = snapNodePosition(laidOut, target.id, candidate, {
    gridSize: 8,
    pinSnapThreshold: 10
  });

  assert.deepEqual(snapToGrid({ x: 13, y: 19 }, 8), { x: 16, y: 16 });
  assert.ok(["n1", "n0"].includes(snapped.snap.net));
  assert.equal(snapped.position.y + targetPinOffset, snapped.snap.targetY);
});

test("layout node position overrides reroute connected edges", async () => {
  const source = await readFile(fixtureUrl, "utf8");
  const design = parseVerilog(source);
  const graph = buildSchematicGraph(design.modules[0], { builtinCellRecognition: false });
  const base = (await layoutGraph(graph));
  const node = base.nodes.find((item) => item.id === "cell:u_join");
  const adjusted = (await layoutGraph(graph, {
    nodePositions: new Map([[node.id, { x: node.x + 48, y: node.y + 36 }]])
  }));
  const adjustedNode = adjusted.nodes.find((item) => item.id === node.id);
  const adjustedInputEdge = adjusted.edges.find((edge) => edge.target === node.id);

  assert.equal(adjustedNode.x, node.x + 48);
  assert.equal(adjustedNode.y, node.y + 36);
  assert.equal(adjustedInputEdge.points.at(-1).x, adjustedNode.x);
  assert.ok(adjustedInputEdge.points.at(-1).y >= adjustedNode.y);
});

test("layout node size overrides redistribute pins and reroute edges", async () => {
  const graph = createRoutingTestGraph();
  const base = (await layoutGraph(graph));
  const adjusted = (await layoutGraph(graph, {
    nodeSizes: {
      "cell:u1": {
        width: 160,
        height: 144
      }
    }
  }));
  const baseTarget = base.nodes.find((item) => item.id === "cell:u1");
  const adjustedTarget = adjusted.nodes.find((item) => item.id === "cell:u1");
  const baseInputPin = baseTarget.ports.find((port) => port.pin === "A");
  const adjustedInputPin = adjustedTarget.ports.find((port) => port.pin === "A");
  const edge = adjusted.edges.find((item) => item.target === "cell:u1");

  assert.equal(adjustedTarget.width, 160);
  assert.equal(adjustedTarget.height, 144);
  assert.ok(adjustedInputPin.y > baseInputPin.y);
  assert.equal(edge.points.at(-1).y, adjustedTarget.y + adjustedInputPin.y);
});

test("cell pins use one port-unit spacing by default", async () => {
  const source = await readFile(fixtureUrl, "utf8");
  const design = parseVerilog(source);
  const graph = buildSchematicGraph(design.modules[0], { builtinCellRecognition: false });
  const laidOut = (await layoutGraph(graph));
  const cell = laidOut.nodes.find((item) => item.id === "cell:u_join");
  const inputYs = cell.ports
    .filter((port) => port.direction === "input")
    .map((port) => port.y)
    .toSorted((left, right) => left - right);

  assert.ok(inputYs.length >= 3);
  assert.ok(minGap(inputYs) >= 36);
});









test("long localized input names do not overlap upstream cells", async () => {
  const longInput = "very_long_hierarchical_input_name_that_must_fit_inside_the_port";
  const source = `module m(a, \\${longInput} , y);
input a; input \\${longInput} ; output y; wire n;
BUF u0 (.A(a), .Z(n));
AND2 u1 (.A1(n), .A2(\\${longInput} ), .Z(y));
endmodule`;
  const design = parseVerilog(source);
  const laidOut = (await layoutGraph(buildSchematicGraph(design.modules[0], { builtinCellRecognition: false }), {
    localizeSingleFanoutInputs: true
  }));
  const input = laidOut.nodes.find((node) => node.kind === "input" && node.ref.name === longInput);
  const inputEdge = laidOut.edges.find((edge) => edge.source === input.id);

  assert.ok(input.width > 220);
  assert.equal(inputEdge.routeStatus, "routed");
  assert.ok(inputEdge.points.length >= 2);
  assert.equal(overlappingNodes(laidOut).length, 0);
});

test("active layout routes single-load inputs to their consuming pins", async () => {
  const source = `module m(a,b,c,y);
input a,b,c; output y; wire n0;
BUF u0 (.A(a), .Z(n0));
AND3 u1 (.A1(n0), .A2(b), .A3(c), .Z(y));
endmodule`;
  const graph = (await layoutGraph(buildSchematicGraph(parseVerilog(source).modules[0], { builtinCellRecognition: false })));
  const inputs = graph.nodes.filter((node) => node.kind === "input");
  const inputEdges = graph.edges.filter((edge) => inputs.some((input) => input.id === edge.source));

  assert.equal(inputs.length, 3);
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  assert.ok(inputEdges.every((edge) => nodes.get(edge.source).x + nodes.get(edge.source).width <= nodes.get(edge.target).x));
  assert.ok(inputEdges.every((edge) => edge.routeStatus === "routed"));
  assert.equal(edgesCrossingNonEndpoints(graph).length, 0);
  assert.equal(overlappingDifferentNetSegments(graph).length, 0);
  assert.equal(overlappingNodes(graph).length, 0);
});

test("active layout retains each early-output driver in a multi-output graph", async () => {
  const source = `module m(a, early, y);
input a; output early; output y; wire n;
BUF u0 (.A(a), .Z(early));
BUF u1 (.A(early), .Z(n));
BUF u2 (.A(n), .Z(y));
endmodule`;
  const design = parseVerilog(source);
  const laidOut = (await layoutGraph(buildSchematicGraph(design.modules[0], { builtinCellRecognition: false })));
  const early = laidOut.nodes.find((node) => node.id === "output:early");
  const final = laidOut.nodes.find((node) => node.id === "output:y");
  const earlyEdge = laidOut.edges.find((edge) => edge.target === early.id);

  assert.equal(earlyEdge.source, "cell:u0");
  assert.ok(laidOut.edges.some((edge) => edge.source === "cell:u2" && edge.target === final.id));
  assert.equal(earlyEdge.routeStatus, "routed");
  assert.equal(overlappingNodes(laidOut).length, 0);
});





test("independently composed alternate fixture preserves ordered signal flow", async () => {
  // The retired design's coordinate assertions cannot describe this new input.
  const design = parseVerilog(await readFile(fixtureUrl, "utf8"));
  const module = design.modules.find((item) => item.name.endsWith("_Flex"));
  const graph = (await layoutGraph(buildSchematicGraph(module, { builtinCellRecognition: false }), {
    layoutPolicy: DEFAULT_LAYOUT_POLICY
  }));
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const [source, target] of [["u_product", "u_invert"], ["u_invert", "u_mix"]]) {
    assert.ok(nodes.get(`cell:${source}`).x < nodes.get(`cell:${target}`).x);
    assert.ok(graph.edges.some((edge) => edge.source === `cell:${source}` && edge.target === `cell:${target}`));
  }
  assert.equal(overlappingNodes(graph).length, 0);
  assert.deepEqual(validateLayoutGraph(graph), []);
});



test("Debug layout golden records moved nodes, route geometry and diff summary", async () => {
  const source = await readFile(fixtureUrl, "utf8");
  const design = parseVerilog(source);
  const graph = buildSchematicGraph(design.modules[0], { builtinCellRecognition: false });
  const base = (await layoutGraph(graph));
  const node = base.nodes.find((item) => item.kind === "cell");
  const adjusted = (await layoutGraph(graph, {
    nodePositions: { [node.id]: { x: node.x + 20, y: node.y + 10 } }
  }));
  const golden = createLayoutGolden(adjusted, {
    diagnostics: true, baseGraph: base, layoutOptions: { layoutPolicy: DEFAULT_LAYOUT_POLICY }
  });
  const diff = golden.diff;

  assert.equal(golden.kind, "netlist-layout-golden");
  assert.equal(golden.version, 3);
  assert.deepEqual(golden.layoutOptions.layoutPolicy, DEFAULT_LAYOUT_POLICY);
  assert.ok(golden.nodes.some((item) => item.id === node.id && item.x === node.x + 20));
  assert.ok(golden.nodes.every((item) => Number.isFinite(item.width) && Number.isFinite(item.height)));
  assert.equal(golden.edges.length, adjusted.edges.length);
  assert.ok(golden.edges.every((item) => Array.isArray(item.points) && item.routeKind));
  assert.equal(diff.movedNodeCount, 1);
  assert.equal(diff.maxMove, 22.4);
  assert.ok(diff.changedEdgeCount > 0);
  assert.equal(diff.changedEdgeCount, diff.changedEdges.length);
});

test("unknown cells render as blackboxes", async () => {
  const source = "module m(a,y); input a; output y; AOI21_X1 u0 (.A1(a), .ZN(y)); endmodule";
  const design = parseVerilog(source);
  const graph = buildSchematicGraph(design.modules[0], { builtinCellRecognition: false });
  const laidOut = (await layoutGraph(graph));
  const svg = renderSchematicSvg(laidOut);
  const node = graph.nodes.find((item) => item.kind === "cell");

  assert.equal(node.gateKind, "blackbox");
  assert.equal(node.title, "AOI21");
  assert.match(svg, /class="node blackbox cell"/);
  assert.match(svg, />AOI21<\/text>/);
  assert.match(svg, /<title>AOI21_X1: u0;/);
  assert.match(svg, /AOI21_X1 \| y \| fo 1/);
});

test("submodule instances use referenced module port directions", async () => {
  const source = `module leaf(request,response);
input request; output response;
BUF u0 (.A(request), .Z(response));
endmodule
module top(a,y);
input a; output y;
leaf u_leaf (.request(a), .response(y));
endmodule`;
  const design = parseVerilog(source);
  const top = design.modules.find((module) => module.name === "top");
  const graph = buildSchematicGraph(top, { moduleLibrary: design.modules });
  const instance = graph.nodes.find((node) => node.id === "cell:u_leaf");

  assert.equal(instance.gateKind, "module");
  assert.equal(instance.title, "MODULE");
  assert.equal(instance.inferenceSource, "module-definition");
  assert.equal(instance.referencedModuleName, "leaf");
  assert.deepEqual(instance.pinDirections.request, {
    direction: "input",
    source: "module-definition",
    moduleName: "leaf"
  });
  assert.equal(instance.pinDirections.response.direction, "output");
  assert.ok(graph.edges.some((edge) => edge.source === "input:a" && edge.target === instance.id));
  assert.ok(graph.edges.some((edge) => edge.source === instance.id && edge.target === "output:y"));
  assert.ok(!graph.nodes.some((node) => node.id === "implicit:y"));

  const positionedGraph = (await layoutGraph(graph));
  const positionedInstance = positionedGraph.nodes.find((node) => node.id === instance.id);
  const svg = renderSchematicSvg(positionedGraph);
  assert.equal(positionedInstance.ports.find((port) => port.pin === "request").side, "left");
  assert.equal(positionedInstance.ports.find((port) => port.pin === "response").side, "right");
  assert.match(svg, /data-navigation-kind="unit" data-navigation-id="leaf"/);
  assert.match(svg, /double-click to open leaf/);
});

test("packed vector ports drive and load their selected bits without implicit nodes", () => {
  const source = `module vector_top(a, y);
input [1:0] a; output [1:0] y;
BUF u0 (.A(a[0]), .Z(y[0]));
BUF u1 (.A(a[1]), .Z(y[1]));
endmodule`;
  const module = parseVerilog(source).modules[0];
  const graph = buildSchematicGraph(module);

  assert.deepEqual(
    graph.nodes.filter((node) => node.kind === "input").map((node) => node.label),
    ["a[1]", "a[0]"]
  );
  assert.deepEqual(
    graph.nodes.filter((node) => node.kind === "output").map((node) => node.label),
    ["y[1]", "y[0]"]
  );
  assert.equal(graph.nodes.some((node) => node.kind === "implicit"), false);
  assert.equal(graph.edges.length, 4);
  assert.ok(graph.edges.some((edge) => edge.net === "a[0]" && edge.source === "input:a_0_"));
  assert.ok(graph.edges.some((edge) => edge.net === "y[1]" && edge.target === "output:y_1_"));
});

test("single-bit packed ports remain connected across hierarchical modules", async () => {
  const design = parseVerilog(await readFile(vectorHierarchyUrl, "utf8"));
  const top = design.modules.find((module) => module.name === "packed_pipeline");
  const child = design.modules.find((module) => module.name === "packed_selector");
  const options = { builtinCellRecognition: false, moduleLibrary: design.modules };
  const topGraph = buildSchematicGraph(top, options);
  const rawChildGraph = buildSchematicGraph(child, options);
  const childGraph = normalizeGraphAliases(rawChildGraph, { showAliases: false });
  const laidOutTop = (await layoutGraph(topGraph));
  const laidOutChild = (await layoutGraph(childGraph));
  assert.ok(topGraph.nodes.some((node) => node.id === "input:a_in_0_" && node.label === "a_in[0]"));
  assert.ok(topGraph.nodes.some((node) => node.id === "output:y_out_0_" && node.label === "y_out[0]"));
  assert.ok(topGraph.edges.some((edge) => edge.source === "input:a_in_0_" && edge.target === "cell:u_select" && edge.net === "a_in[0]"));
  assert.ok(topGraph.edges.some((edge) => edge.source === "cell:result_reg_0_" && edge.sourcePin === "Q" &&
    edge.target === "output:y_out_0_" && edge.net === "y_out[0]"));
  assert.equal(topGraph.nodes.some((node) => node.kind === "implicit"), false);
  assert.equal(childGraph.nodes.some((node) => node.kind === "assign" || node.kind === "implicit"), false);
  const mux = rawChildGraph.nodes.find((node) => node.id === "cell:u_mux");
  assert.deepEqual(mux.pinDirections.S, { direction: "input", source: "cell-rule", role: "select", side: "left" });
  const positionedMux = laidOutChild.nodes.find((node) => node.id === mux.id);
  assert.equal(positionedMux.gateKind, "mux");
  assert.equal(positionedMux.ports.find((port) => port.pin === "S").side, "left");
  assert.ok(childGraph.edges.some((edge) => edge.source === "input:choose" && edge.target === mux.id && edge.targetPin === "S"));
  assert.deepEqual(validateLayoutGraph(laidOutChild), []);
  assert.deepEqual(validateLayoutGraph(laidOutTop), []);
  assert.equal(overlappingNodes(laidOutTop).length, 0);
});

test("cell pin direction overrides repair unknown cell connectivity", async () => {
  const source = "module m(a,y); input a; output y; MYSTERY u0 (.A(a), .B(y)); endmodule";
  const design = parseVerilog(source);
  const graph = buildSchematicGraph(design.modules[0], { builtinCellRecognition: false,
    overrides: {
      cellPinDirections: {
        u0: {
          B: "output"
        }
      }
    }
  });
  const laidOut = (await layoutGraph(graph));
  const outputEdge = graph.edges.find((edge) => edge.target === "output:y");
  const cell = laidOut.nodes.find((node) => node.id === "cell:u0");
  const bPort = cell.ports.find((port) => port.pin === "B");

  assert.equal(outputEdge.source, "cell:u0");
  assert.equal(outputEdge.sourcePin, "B");
  assert.equal(bPort.direction, "output");
  assert.equal(bPort.side, "right");
});

test("unknown cells use the final pin fallback to connect an inferred output", () => {
  const source = "module m(a,y); input a; output y; MYSTERY u0 (.A(a), .B(y)); endmodule";
  const graph = buildSchematicGraph(parseVerilog(source).modules[0]);
  const cell = graph.nodes.find((node) => node.id === "cell:u0");

  assert.equal(cell.pinDirections.A.direction, "input");
  assert.equal(cell.pinDirections.B.direction, "output");
  assert.equal(cell.pinDirections.B.source, "fallback-guarantee");
  assert.ok(graph.edges.some((edge) =>
    edge.source === "input:a" && edge.target === "cell:u0" && edge.targetPin === "A"
  ));
  assert.ok(graph.edges.some((edge) =>
    edge.source === "cell:u0" && edge.target === "output:y" && edge.sourcePin === "B"
  ));
});

test("node property overrides update graph metadata", () => {
  const source = "module m(a,y); input a; output y; BUF u0 (.A(a), .Z(y)); endmodule";
  const design = parseVerilog(source);
  const graph = buildSchematicGraph(design.modules[0], {
    overrides: {
      nodeProperties: {
        "cell:u0": {
          label: "fixed_u0",
          title: "MANUAL",
          gateKind: "blackbox"
        }
      }
    }
  });
  const node = graph.nodes.find((item) => item.id === "cell:u0");

  assert.equal(node.label, "fixed_u0");
  assert.equal(node.title, "MANUAL");
  assert.equal(node.gateKind, "blackbox");
});

test("standard timing logs attach pin timing to matching cells", () => {
  const timing = parseTimingLog(`@module demo
point at rt slack
u0/A1 0.453205 0.100524 -0.352681
u0/ZN 0.423782 0.090101 -0.333681
`);
  const graph = {
    nodes: [
      {
        id: "cell:u0",
        kind: "cell",
        label: "u0",
        ref: { instance: "u0" }
      }
    ],
    edges: []
  };
  const annotated = annotateGraphTiming(graph, timing);

  assert.equal(timing.instanceCount, 1);
  assert.equal(annotated.nodes[0].timing.worstPin, "A1");
  assert.equal(annotated.nodes[0].timing.pins.ZN.slack, -0.333681);
  assert.equal(annotated.nodes[0].timing.worstSlack, -0.352681);
  assert.equal(annotated.nodes[0].timing.badge.label, "A1 slack -0.353");
});

test("timing parser accepts headerless 4-column rows and CSV rows", () => {
  const timing = parseTimingLog(`
u0/A1, 0.453205, 0.100524, -0.352681
u0/ZN, 0.423782, 0.090101, -0.333681
`);
  const graph = {
    nodes: [{ id: "cell:u0", kind: "cell", label: "u0", ref: { instance: "u0" } }],
    edges: []
  };
  const annotated = annotateGraphTiming(graph, timing);

  assert.deepEqual(Object.keys(annotated.nodes[0].timing.pins), ["A1", "ZN"]);
  assert.equal(annotated.nodes[0].timing.pins.A1.at, 0.453205);
  assert.equal(annotated.nodes[0].timing.worstPin, "A1");
});

test("timing parser recognizes multiple instances in arbitrary order", () => {
  const timing = parseTimingLog(`# comment line
point at rt slack
top/u1/ZN 0.200 0.100 -0.020
top/u0/B  0.400 0.300 -0.040
top/u0/A  0.300 0.200 -0.030`);
  const graph = {
    nodes: [
      { id: "cell:u0", kind: "cell", label: "u0", ref: { instance: "u0" } },
      { id: "cell:u1", kind: "cell", label: "u1", ref: { instance: "u1" } }
    ],
    edges: []
  };
  const annotated = annotateGraphTiming(graph, timing);

  assert.equal(timing.instanceCount, 2);
  assert.equal(annotated.nodes[1].timing.pins.ZN.slack, -0.02);
  assert.deepEqual(Object.keys(annotated.nodes[0].timing.pins), ["B", "A"]);
  assert.equal(annotated.nodes[0].timing.worstPin, "B");
});

test("timing annotation uses the longest hierarchical instance suffix", () => {
  const timing = parseTimingLog(`
point at rt slack
wrapper_demo/stage/combine/Z 0.818539 0.813487 -0.005052
`);
  const graph = {
    nodes: [
      {
        id: "cell:leaf",
        kind: "cell",
        label: "combine",
        ref: { instance: "combine" }
      },
      {
        id: "cell:hierarchical",
        kind: "cell",
        label: "\\stage/combine",
        ref: { instance: "stage/combine" }
      }
    ],
    edges: []
  };
  const annotated = annotateGraphTiming(graph, timing);

  assert.equal(
    annotated.nodes[1].timing.fullPath,
    "wrapper_demo/stage/combine"
  );
  assert.equal(annotated.nodes[0].timing, undefined);
  assert.equal(annotated.nodes[1].timing.pins.Z.slack, -0.005052);
});

test("timing annotation scopes duplicate Flex instance names to the current module", () => {
  const firstModule = "logic/small_Flex";
  const secondModule = "logic/branch_Flex";
  const timing = parseTimingLog(`
@module ${firstModule}
point at rt slack
${firstModule}/u1/Z  0.179111 0.170000 -0.009111
${firstModule}/u0/ZN 0.062084 0.050000 -0.012084

@module ${secondModule}
point at rt slack
${secondModule}/u1/Z  0.185934 0.180000 -0.005934
${secondModule}/u0/ZN 0.027266 0.020000 -0.007266
`);
  const makeGraph = (moduleName) => ({
    moduleName,
    nodes: ["u0", "u1"].map((instance) => ({
      id: `cell:${instance}`,
      kind: "cell",
      label: instance,
      ref: { instance }
    })),
    edges: []
  });

  const first = annotateGraphTiming(makeGraph(firstModule), timing);
  const second = annotateGraphTiming(makeGraph(secondModule), timing);

  assert.equal(first.nodes[0].timing.pins.ZN.slack, -0.012084);
  assert.equal(first.nodes[1].timing.pins.Z.slack, -0.009111);
  assert.equal(second.nodes[0].timing.pins.ZN.slack, -0.007266);
  assert.equal(second.nodes[1].timing.pins.Z.slack, -0.005934);
});

test("timing badge choices select the cell corner metric", () => {
  const timing = parseTimingLog(`
point at rt slack
u0/A1 0.453205 0.100524 -0.352681
u0/ZN 0.423782 0.090101 -0.333681
`);
  const graph = {
    moduleDisplayName: "timing",
    width: 220,
    height: 160,
    nodes: [
      {
        id: "cell:u0",
        kind: "cell",
        gateKind: "buf",
        label: "u0",
        title: "BUF",
        x: 40,
        y: 40,
        width: 120,
        height: 72,
        ports: [],
        ref: { instance: "u0" }
      }
    ],
    edges: []
  };
  const annotated = annotateGraphTiming(graph, timing, {
    badgeChoices: {
      u0: { pin: "ZN", metric: "at" }
    }
  });
  const svg = renderSchematicSvg(annotated);

  assert.equal(annotated.nodes[0].timing.badge.label, "ZN at 0.424");
  assert.match(svg, /ZN at 0\.424/);
});

test("timing badges default to all input AT plus output AT and slack", () => {
  const timing = parseTimingLog(`
point at rt slack
u0/A1 0.453205 0.100524 -0.352681
u0/ZN 0.423782 0.090101 -0.333681
u0/A2 0.401234 0.110101 -0.291133
`);
  const graph = {
    moduleDisplayName: "timing",
    width: 220,
    height: 160,
    nodes: [
      {
        id: "cell:u0",
        kind: "cell",
        gateKind: "buf",
        label: "u0",
        title: "BUF",
        x: 40,
        y: 40,
        width: 120,
        height: 72,
        ports: [],
        pinDirections: {
          A1: { direction: "input" },
          A2: { direction: "input" },
          ZN: { direction: "output" }
        },
        ref: {
          instance: "u0",
          pins: [
            { pin: "A1", pinDisplayName: "A1" },
            { pin: "A2", pinDisplayName: "A2" },
            { pin: "ZN", pinDisplayName: "ZN" }
          ]
        }
      }
    ],
    edges: []
  };
  const defaults = annotateGraphTiming(graph, timing);
  const selected = annotateGraphTiming(graph, timing, {
    badgeChoices: {
      u0: [
        { pin: "A1", metric: "at" },
        { pin: "ZN", metric: "slack" }
      ]
    }
  });
  const hidden = annotateGraphTiming(graph, timing, {
    badgeChoices: { u0: [] }
  });

  assert.deepEqual(
    defaults.nodes[0].timing.badges.map(({ pin, metric }) => ({ pin, metric })),
    [
      { pin: "A1", metric: "at" },
      { pin: "A2", metric: "at" },
      { pin: "ZN", metric: "at" },
      { pin: "ZN", metric: "slack" }
    ]
  );
  assert.match(renderSchematicSvg(defaults), /A1 at 0\.453/);
  assert.match(renderSchematicSvg(defaults), /A2 at 0\.401/);
  assert.match(renderSchematicSvg(defaults), /ZN at 0\.424 slack -0\.334/);
  assert.equal(defaults.nodes[0].timing.badgePosition, "bottom-right");
  assert.match(renderSchematicSvg(defaults), /timing-badge-bottom-right[^>]*text-anchor="end"/);
  // The compact rectangle leaves one row below the instance caption.
  const rectangle = { presentationPolicy: { gateSymbolMode: "rectangle" } };
  assert.match(renderSchematicSvg(defaults, rectangle), /timing-badge-bottom-right[^>]*y="104"[^>]*text-anchor="end"/);
  assert.match(renderSchematicSvg(selected), /A1 at 0\.453/);
  assert.match(renderSchematicSvg(selected), /ZN slack -0\.334/);
  assert.doesNotMatch(renderSchematicSvg(hidden), /timing-badge/);
});

test("timing badge position supports every cell corner", () => {
  const timing = parseTimingLog(`
point at rt slack
u0/ZN 0.423782 0.090101 -0.333681
`);
  const graph = {
    moduleDisplayName: "timing",
    width: 220,
    height: 160,
    nodes: [{
      id: "cell:u0",
      kind: "cell",
      gateKind: "buf",
      label: "u0",
      title: "BUF",
      x: 40,
      y: 40,
      width: 120,
      height: 72,
      ports: [],
      ref: { instance: "u0" }
    }],
    edges: []
  };
  const topLeft = annotateGraphTiming(graph, timing, {
    badgeChoices: { u0: [{ pin: "ZN", metric: "at" }] },
    badgePositions: { u0: "top-left" }
  });
  const bottomLeft = annotateGraphTiming(graph, timing, {
    badgeChoices: { u0: [{ pin: "ZN", metric: "at" }] },
    badgePositions: { u0: "bottom-left" }
  });

  const rectangle = { presentationPolicy: { gateSymbolMode: "rectangle" } };
  assert.match(renderSchematicSvg(topLeft, rectangle), /timing-badge-top-left[^>]*x="46"[^>]*y="54"[^>]*text-anchor="start"/);
  assert.match(renderSchematicSvg(bottomLeft, rectangle), /timing-badge-bottom-left[^>]*x="46"[^>]*y="104"[^>]*text-anchor="start"/);
  // Conventional gates fit to the silhouette while preserving top/bottom preference.
  assert.match(renderSchematicSvg(topLeft), /timing-badge-top-left[^>]*y="52"[^>]*text-anchor="start"/);
  assert.match(renderSchematicSvg(bottomLeft), /timing-badge-bottom-left[^>]*y="106"[^>]*text-anchor="start"/);
});

test("svg marks cells and pins with critical timing", () => {
  const svg = renderSchematicSvg({
    moduleDisplayName: "timing",
    width: 220,
    height: 160,
    nodes: [
      {
        id: "cell:u0",
        kind: "cell",
        gateKind: "buf",
        label: "u0",
        title: "BUF",
        x: 40,
        y: 40,
        width: 120,
        height: 72,
        ports: [{ pin: "A1", direction: "input", side: "left", x: 0, y: 36 }],
        timing: {
          worstPin: "A1",
          worstSlack: -0.35,
          pins: {
            A1: { pin: "A1", at: 0.4, rt: 0.1, slack: -0.35 }
          }
        }
      }
    ],
    edges: []
  });

  assert.match(svg, /timing-critical/);
  assert.match(svg, /pin-critical/);
  assert.match(svg, /-0\.350/);
});

test("svg marks crossing wires with bridges", () => {
  const graph = {
    moduleDisplayName: "crossing",
    width: 220,
    height: 180,
    nodes: [],
    edges: [
      {
        id: "edge:h",
        net: "h",
        label: "h",
        points: [
          { x: 20, y: 80 },
          { x: 180, y: 80 }
        ],
        labelPoint: { x: 90, y: 72 }
      },
      {
        id: "edge:v",
        net: "v",
        label: "v",
        points: [
          { x: 100, y: 30 },
          { x: 100, y: 140 }
        ],
        labelPoint: { x: 104, y: 82 }
      }
    ]
  };
  const svg = renderSchematicSvg(graph);
  const previewSvg = renderSchematicSvg(graph, { wireBridges: false });

  assert.match(svg, /wire-hit-area/);
  assert.match(svg, /class="wire-hit-area"[^>]*pointer-events="stroke"/);
  assert.match(svg, /wire-bridge-cutout/);
  assert.match(svg, /wire-bridge/);
  assert.doesNotMatch(previewSvg, /wire-bridge/);
  assert.match(previewSvg, /class="wire"/);
});

test("same-net crossings do not render bridges", () => {
  const svg = renderSchematicSvg({
    moduleDisplayName: "junction",
    width: 220,
    height: 180,
    nodes: [],
    edges: [
      {
        id: "edge:h",
        net: "n",
        label: "n",
        points: [
          { x: 20, y: 80 },
          { x: 180, y: 80 }
        ],
        labelPoint: { x: 90, y: 72 }
      },
      {
        id: "edge:v",
        net: "n",
        label: "n",
        points: [
          { x: 100, y: 30 },
          { x: 100, y: 140 }
        ],
        labelPoint: { x: 104, y: 82 }
      }
    ]
  });

  assert.doesNotMatch(svg, /wire-bridge-cutout/);
});

function createRoutingTestGraph() {
  return {
    moduleName: "routing_test",
    moduleDisplayName: "routing_test",
    diagnostics: [],
    stats: {
      ports: 1,
      nets: 3,
      cells: 2,
      assigns: 0
    },
    nodes: [
      {
        id: "input:a",
        kind: "input",
        label: "a",
        title: "INPUT",
        order: 0
      },
      {
        id: "cell:u0",
        kind: "cell",
        gateKind: "buf",
        inferenceSource: "rule",
        label: "u0",
        title: "BUF",
        subtitle: "BUF",
        portDescriptors: testPortDescriptors({ A: { direction: "input" }, Z: { direction: "output" } }),
        ref: {
          pins: [
            { pin: "A", pinDisplayName: "A" },
            { pin: "Z", pinDisplayName: "Z" }
          ]
        }
      },
      {
        id: "cell:u1",
        kind: "cell",
        gateKind: "and",
        inferenceSource: "rule",
        label: "u1",
        title: "BUF",
        subtitle: "BUF",
        portDescriptors: testPortDescriptors({ A: { direction: "input" }, B: { direction: "input" }, Z: { direction: "output" } }),
        ref: {
          pins: [
            { pin: "A", pinDisplayName: "A" },
            { pin: "Z", pinDisplayName: "Z" }
          ]
        }
      }
    ],
    edges: [
      {
        id: "edge:n0",
        source: "input:a",
        target: "cell:u0",
        net: "n0",
        label: "n0",
        sourcePin: "a",
        targetPin: "A"
      },
      {
        id: "edge:n1",
        source: "cell:u0",
        target: "cell:u1",
        net: "n1",
        label: "n1",
        sourcePin: "Z",
        targetPin: "A"
      },
      {
        id: "edge:skip",
        source: "input:a",
        target: "cell:u1",
        net: "n0",
        label: "n0",
        sourcePin: "a",
        targetPin: "B"
      }
    ]
  };
}



function minGap(values) {
  const sorted = values.toSorted((left, right) => left - right);
  let gap = Number.POSITIVE_INFINITY;
  for (let index = 1; index < sorted.length; index += 1) {
    gap = Math.min(gap, sorted[index] - sorted[index - 1]);
  }
  return gap;
}

function testPortDescriptors(pinDirections) {
  return Object.entries(pinDirections).map(([pin, rule]) => ({
    pin,
    rawPin: pin,
    direction: rule.direction,
    side: rule.direction === "output" ? "right" : "left"
  }));
}

function edgesCrossingNonEndpoints(graph) {
  const crossings = [];
  for (const edge of graph.edges) {
    for (let index = 0; index < edge.points.length - 1; index += 1) {
      const start = edge.points[index];
      const end = edge.points[index + 1];
      for (const node of graph.nodes) {
        if (node.id === edge.source || node.id === edge.target) {
          continue;
        }
        if (segmentIntersectsNode(start, end, node)) {
          crossings.push({ edgeId: edge.id, nodeId: node.id });
        }
      }
    }
  }
  return crossings;
}

function overlappingDifferentNetSegments(graph) {
  const overlaps = [];
  for (let leftIndex = 0; leftIndex < graph.edges.length; leftIndex += 1) {
    const left = graph.edges[leftIndex];
    for (let rightIndex = leftIndex + 1; rightIndex < graph.edges.length; rightIndex += 1) {
      const right = graph.edges[rightIndex];
      if (left.net === right.net) continue;
      for (let leftPoint = 0; leftPoint < left.points.length - 1; leftPoint += 1) {
        for (let rightPoint = 0; rightPoint < right.points.length - 1; rightPoint += 1) {
          if (segmentsOverlap(
            left.points[leftPoint], left.points[leftPoint + 1],
            right.points[rightPoint], right.points[rightPoint + 1]
          )) {
            overlaps.push({ leftEdgeId: left.id, rightEdgeId: right.id });
          }
        }
      }
    }
  }
  return overlaps;
}

function segmentsOverlap(a1, a2, b1, b2) {
  if (a1.y === a2.y && b1.y === b2.y && a1.y === b1.y) {
    return rangesOverlap(a1.x, a2.x, b1.x, b2.x);
  }
  if (a1.x === a2.x && b1.x === b2.x && a1.x === b1.x) {
    return rangesOverlap(a1.y, a2.y, b1.y, b2.y);
  }
  return false;
}

function rangesOverlap(a1, a2, b1, b2) {
  return Math.min(Math.max(a1, a2), Math.max(b1, b2)) >
    Math.max(Math.min(a1, a2), Math.min(b1, b2));
}

function overlappingNodes(graph) {
  const overlaps = [];
  for (let leftIndex = 0; leftIndex < graph.nodes.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < graph.nodes.length; rightIndex += 1) {
      const left = graph.nodes[leftIndex];
      const right = graph.nodes[rightIndex];
      if (nodesOverlap(left, right)) {
        overlaps.push({ leftId: left.id, rightId: right.id });
      }
    }
  }
  return overlaps;
}

function nodesOverlap(left, right) {
  return (
    left.x < right.x + right.width &&
    left.x + left.width > right.x &&
    left.y < right.y + right.height &&
    left.y + left.height > right.y
  );
}

function segmentIntersectsNode(start, end, node) {
  const padding = 8;
  const box = {
    left: node.x - padding,
    right: node.x + node.width + padding,
    top: node.y - padding,
    bottom: node.y + node.height + padding
  };
  if (start.y === end.y) {
    const x1 = Math.min(start.x, end.x);
    const x2 = Math.max(start.x, end.x);
    return start.y >= box.top && start.y <= box.bottom && x2 > box.left && x1 < box.right;
  }
  if (start.x === end.x) {
    const y1 = Math.min(start.y, end.y);
    const y2 = Math.max(start.y, end.y);
    return start.x >= box.left && start.x <= box.right && y2 > box.top && y1 < box.bottom;
  }
  return false;
}

test("Adjust rejects foreign physical nets that share an input pin", async () => {
  const base = await layoutGraph(createRoutingTestGraph());
  const invalid = { ...base, edges: base.edges.map((edge) => edge.id === "edge:skip" ? { ...edge, targetPin: "A" } : edge) };
  const target = base.nodes.find((node) => node.id === "cell:u1");
  const adjusted = applyPositionedOverrides(invalid, {
    nodePositions: new Map([[target.id, { x: target.x, y: target.y + 96 }]])
  });
  assert.ok(adjusted.edges.some((edge) => ["edge:skip", "edge:n1"].includes(edge.id) && edge.routeStatus === "unroutable"));
  assert.equal(adjusted.layoutStatus, "unroutable");
  assert.ok(validateLayoutGraph(adjusted).some((entry) => entry.code === "missing-route"));
});
