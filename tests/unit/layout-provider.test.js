import assert from "node:assert/strict";
import test from "node:test";
import {
  getLayoutProvider,
  listLayoutProviders
} from "../../src/layout/layoutProvider.js";
import { ELK_LAYOUT_PROVIDER_ID, ElkLayoutProvider } from "../../src/layout/elkLayoutProvider.js";
import { NATIVE_LAYERED_LAYOUT_PROVIDER_ID, NativeLayeredLayoutProvider } from "../../src/layout/anchor_layout_provider.js";

const graph = {
  moduleName: "m",
  moduleDisplayName: "m",
  nodes: [
    { id: "input:a", kind: "input", label: "a", order: 0, ref: { name: "a" } },
    { id: "output:y", kind: "output", label: "y", order: 1, ref: { name: "y" } }
  ],
  edges: [{ id: "e0", source: "input:a", target: "output:y", net: "a", label: "a" }],
  diagnostics: [],
  stats: { ports: 2, nets: 1, cells: 0, assigns: 0 }
};

test("active default provider exposes an asynchronous layout contract", async () => {
  const provider = getLayoutProvider();
  const positioned = await provider.layout(graph);
  assert.equal(provider.id, NATIVE_LAYERED_LAYOUT_PROVIDER_ID);
  assert.equal(positioned.layoutStatus, "routed");
  assert.equal(positioned.validationMetrics.total, 0);
  assert.ok(positioned.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y)));
  assert.ok(positioned.edges[0].points.length >= 2);
});

test("layout provider registry exposes only active providers and rejects retired or unknown requests", () => {
  assert.deepEqual(listLayoutProviders().map((provider) => provider.id), [NATIVE_LAYERED_LAYOUT_PROVIDER_ID, ELK_LAYOUT_PROVIDER_ID]);
  assert.equal(getLayoutProvider().id, NATIVE_LAYERED_LAYOUT_PROVIDER_ID);
  const native = getLayoutProvider(NATIVE_LAYERED_LAYOUT_PROVIDER_ID);
  assert.ok(native instanceof NativeLayeredLayoutProvider);
  assert.equal(native.profile, "anchor");
  assert.equal(native.experimental, false);
  assert.equal(native.executionMode, "async");
  assert.equal(getLayoutProvider(ELK_LAYOUT_PROVIDER_ID).executionMode, "async");
  for (const id of ["simple-layered", "missing", ""]) {
    assert.throws(() => getLayoutProvider(id), (error) => {
      assert.equal(error.code, "LAYOUT_PROVIDER_UNSUPPORTED");
      assert.equal(error.providerId, id);
      assert.deepEqual(error.availableProviderIds, [NATIVE_LAYERED_LAYOUT_PROVIDER_ID, ELK_LAYOUT_PROVIDER_ID]);
      return true;
    });
  }
});



test("ELK provider normalizes async layout output", async () => {
  let elkInput;
  const provider = new ElkLayoutProvider({
    elkFactory: () => ({
      layout: async (input) => {
        elkInput = input;
        return ({
        ...input,
        width: 500,
        height: 200,
        children: input.children.map((child, index) => ({ ...child, x: index * 250, y: 50 })),
        edges: input.edges.map((edge) => ({
          ...edge,
          sections: [{ startPoint: { x: 100, y: 70 }, bendPoints: [], endPoint: { x: 250, y: 70 } }]
        }))
        });
      }
    })
  });
  const positioned = await provider.layout(graph, {
    nodePositions: new Map([["output:y", { x: 420, y: 140 }]]),
    layoutPolicy: { spacing: { cellSpacing: 32 } }
  });
  assert.equal(positioned.layoutProvider, ELK_LAYOUT_PROVIDER_ID);
  assert.equal(positioned.nodes.find((node) => node.id === "output:y").x, 420);
  assert.equal(positioned.edges[0].routeKind, "positioned-override");
  assert.ok(positioned.edges[0].points.length >= 2);
  assert.ok(elkInput.children.every((child) => child.ports.length > 0));
  assert.match(elkInput.edges[0].sources[0], /::output:/);
  assert.match(elkInput.edges[0].targets[0], /::input:/);
  assert.equal(elkInput.layoutOptions["elk.spacing.nodeNode"], "72");
  assert.equal(elkInput.layoutOptions["elk.layered.spacing.nodeNodeBetweenLayers"], "104");
});

test("ELK fanout edges share the exact source pin instead of splitting on the node border", async () => {
  const fanoutGraph = {
    ...graph,
    nodes: [
      {
        id: "cell:u0",
        kind: "cell",
        label: "u0",
        gateKind: "buffer",
        ref: { pins: [{ pin: "A", net: "a" }, { pin: "ZN", net: "n" }] },
        pinDirections: { A: { direction: "input" }, ZN: { direction: "output" } },
        portDescriptors: [
          { pin: "A", rawPin: "A", direction: "input", side: "left" },
          { pin: "ZN", rawPin: "ZN", direction: "output", side: "right" }
        ]
      },
      { id: "output:y0", kind: "output", label: "y0", ref: { name: "y0" } },
      { id: "output:y1", kind: "output", label: "y1", ref: { name: "y1" } }
    ],
    edges: [
      { id: "e0", source: "cell:u0", sourcePin: "ZN", target: "output:y0", targetPin: "y0", net: "n" },
      { id: "e1", source: "cell:u0", sourcePin: "ZN", target: "output:y1", targetPin: "y1", net: "n" }
    ]
  };
  const provider = new ElkLayoutProvider({
    elkFactory: () => ({
      layout: async (input) => ({
        ...input,
        width: 600,
        height: 240,
        children: input.children.map((child, index) => ({ ...child, x: index ? 450 : 50, y: index * 90 })),
        edges: input.edges.map((edge, index) => ({
          ...edge,
          sections: [{
            startPoint: { x: 180, y: 45 + index * 30 },
            bendPoints: [{ x: 320, y: 45 + index * 30 }],
            endPoint: { x: 450, y: 18 + index * 90 }
          }]
        }))
      })
    })
  });

  const positioned = await provider.layout(fanoutGraph);
  assert.deepEqual(positioned.edges[0].points[0], positioned.edges[1].points[0]);
  assert.deepEqual(positioned.edges[0].points[1], positioned.edges[1].points[1]);
  assert.equal(positioned.edges[0].points[0].y, 36);
  assert.equal(positioned.edges[0].labelAnchor, "middle");
  assert.equal(positioned.edges[0].showLabel, true);
  assert.ok(positioned.edges[0].labelPoint.x > positioned.edges[0].points[1].x);
  assert.ok(positioned.edges[0].labelPoint.x < positioned.edges[0].points.at(-2).x);
});

test("ELK hides a net label when a short connection cannot contain it", async () => {
  const provider = new ElkLayoutProvider({
    elkFactory: () => ({
      layout: async (input) => ({
        ...input,
        children: input.children.map((child, index) => ({ ...child, x: index * 130, y: 20 })),
        edges: input.edges.map((edge) => ({
          ...edge,
          sections: [{ startPoint: { x: 92, y: 34 }, endPoint: { x: 130, y: 38 } }]
        }))
      })
    })
  });
  const shortLabelGraph = {
    ...graph,
    edges: [{ ...graph.edges[0], label: "a_very_long_net_name" }]
  };

  const positioned = await provider.layout(shortLabelGraph);
  assert.equal(positioned.edges[0].showLabel, false);
});

test("ELK missing edge sections become an explicit unroutable result", async () => {
  const provider = new ElkLayoutProvider({
    elkFactory: () => ({
      layout: async (input) => ({
        ...input,
        children: input.children.map((child, index) => ({ ...child, x: index * 130, y: 20 })),
        edges: input.edges.map((edge) => ({ ...edge }))
      })
    })
  });

  const positioned = await provider.layout(graph);
  const [edge] = positioned.edges;
  assert.equal(edge.routeKind, "unroutable");
  assert.equal(edge.routeStatus, "unroutable");
  assert.deepEqual(edge.points, []);
  assert.equal(edge.routeDiagnostics[0].code, "elk-edge-section-missing");
  assert.equal(positioned.layoutStatus, "unroutable");
  assert.equal(positioned.providerDiagnostics[0].code, "elk-edge-section-missing");
  assert.equal(positioned.providerDiagnostics[0].edgeId, "e0");
});
