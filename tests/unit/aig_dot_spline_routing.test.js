import test from "node:test";
import assert from "node:assert/strict";
import { createDotSplineRouter, trimDotSplineArrow } from "../../tools/research/aig_fast_layout/core_dot_spline_routing.mjs";
import { createPortalGate } from "../../tools/research/aig_fast_layout/core_portals.mjs";
import { createDotCorridorGate } from "../../tools/research/aig_fast_layout/core_dot_corridor.mjs";
import { normalizeOptions } from "../../tools/research/aig_fast_layout/core_graph.mjs";
import { evaluateCurveQuality } from "../../tools/research/aig_fast_layout/quality.mjs";

const freeze = value => { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const circle = (id, x, y, radius) => ({ id, center: { x, y }, x: x - radius, y: y - radius,
  width: 2 * radius, height: 2 * radius, shapes: [{ type: "ellipse", cx: x, cy: y, rx: radius, ry: radius }], labels: [] });
const point = (x, y) => ({ x, y });
const portal = { acceptCubic: () => true, acceptCubicPath: () => true };
const rays = { blocks: () => false };
function fixture({ start = point(50, 160), tip = point(50, 30), obstacles = [], seedPoints } = {}) {
  const source = circle("a", start.x, start.y + 10.001, 10), target = circle("b", tip.x, tip.y - 10, 10);
  const oldEdge = { id: "ab", source: "a", target: "b", paths: [`M${start.x},${start.y} C${start.x},${start.y} ${tip.x},${tip.y + 6.5} ${tip.x},${tip.y + 6.5}`],
    arrows: [{ type: "polygon", points: [tip, point(tip.x + 3.25, tip.y + 6.5), point(tip.x - 3.25, tip.y + 6.5)] }], labels: [] };
  const geometry = { kind: "curve-geometry.v1", bounds: { width: 240, height: 240 }, nodes: [source, target, ...obstacles], edges: [oldEdge] };
  const logical = { original: { id: "ab", source: "a", target: "b" }, source: 0, target: 1, chain: [0, 2, 1] };
  const graph = { nodes: [{ ...source.center, id: "a", index: 0, rank: 0, width: 20, dummy: false },
    { ...target.center, id: "b", index: 1, rank: 2, width: 20, dummy: false },
    { id: "dummy", index: 2, rank: 1, x: (start.x + tip.x) / 2, y: (start.y + tip.y) / 2, width: 2, dummy: true }],
  layers: [[0], [2], [1]], rowHeights: [20, 0, 20], logicalEdges: [logical] };
  const seed = { points: seedPoints || [start, point((start.x + tip.x) / 2, (start.y + tip.y) / 2), tip] };
  const query = (box, charge) => geometry.nodes.filter(node => { charge(); return node.x <= box.x1 && node.x + node.width >= box.x0 && node.y <= box.y1 && node.y + node.height >= box.y0; });
  return { geometry, graph, logical, oldEdge, seed, query };
}
function router(f, extra = {}, certificates = {}) {
  const options = normalizeOptions({ routingPolicy: "dot-spline", portalPolicy: "rank-plane", ...extra });
  return createDotSplineRouter(f.graph, f.geometry, options, certificates.tick || (() => {}), certificates.query || f.query,
    certificates.portal || portal, certificates.rays || rays);
}

test("spline adapter preserves attachments and returns an independently clear clipped curve and arrow atomically", () => {
  const f = fixture({ start: point(50, 160), tip: point(150, 30) }), before = JSON.stringify(f);
  freeze(f.graph); freeze(f.geometry); freeze(f.seed);
  const options = normalizeOptions({ routingPolicy: "dot-spline", portalPolicy: "rank-plane" });
  const gate = createPortalGate(f.graph, options, () => {}), adapter = router(f, {}, { portal: gate });
  const replacement = adapter.tryEdge(f.logical, f.oldEdge, f.seed);
  assert.ok(replacement); assert.equal(adapter.stats.dotSplineAccepted, 1);
  assert.deepEqual(replacement.arrows[0].points[0], f.oldEdge.arrows[0].points[0]);
  assert.ok(replacement.paths[0].startsWith("M50,160 C"));
  assert.notEqual(replacement.arrows[0].points[1].y, replacement.arrows[0].points[2].y, "Arrow follows the new terminal direction");
  assert.equal(JSON.stringify(f), before);
  const quality = evaluateCurveQuality({ ...f.geometry, edges: [{ ...f.oldEdge, ...replacement }] }, { tolerance: .001 });
  assert.equal(quality.incomplete, false); assert.equal(quality.rawCurveNodeCollisionCount, 0);
  assert.equal(quality.arrowNodeCollisionCount, 0); assert.equal(quality.selfCrossingCount, 0);
  assert.ok(adapter.stats.dotSplineSearchWork > adapter.stats.dotSplineFitterStats.dotSplineSearchWork,
    "Adapter work includes trim and final certificates in addition to fitter callback work");
});

test("shape proof rejects interior passage and never exempts either incident endpoint", () => {
  const obstacle = fixture({ obstacles: [circle("wall", 50, 95, 20)] });
  const blocked = router(obstacle), original = JSON.stringify(obstacle.geometry);
  assert.equal(blocked.tryEdge(obstacle.logical, obstacle.oldEdge, obstacle.seed), null);
  assert.ok(blocked.stats.dotSplineRejectedShape > 0); assert.equal(JSON.stringify(obstacle.geometry), original);
  for (const which of ["source", "target"]) {
    const f = fixture();
    if (which === "source") {
      f.oldEdge.paths[0] = "M50,170 C50,170 50,36.5 50,36.5"; f.seed.points[0] = point(50, 170);
    } else { f.oldEdge.arrows[0].points[0] = point(50, 20); f.seed.points[f.seed.points.length - 1] = point(50, 20); }
    const adapter = router(f);
    assert.equal(adapter.tryEdge(f.logical, f.oldEdge, f.seed), null);
    assert.ok(adapter.stats.dotSplineRejectedShape > 0, `${which} shape was not checked`);
  }
});

test("continuous corridor explicit anchors may replace old attachments but still require endpoint clearance", () => {
  const f = fixture(), seed = structuredClone(f.seed);
  seed.points[0] = point(50, 159.9); seed.anchors = { start: seed.points[0], tip: seed.points.at(-1) };
  assert.equal(router(f).tryEdge(f.logical, f.oldEdge, seed), null, 'legacy policy retains its own endpoints');
  const adapter = router(f, { routingPolicy: 'dot-corridor' });
  assert.ok(adapter.tryEdge(f.logical, f.oldEdge, seed));
  seed.points[0] = point(50, 170); seed.anchors.start = seed.points[0];
  const blocked = router(f, { routingPolicy: 'dot-corridor' });
  assert.equal(blocked.tryEdge(f.logical, f.oldEdge, seed), null);
  assert.ok(blocked.stats.dotSplineRejectedShape > 0);
});

test('center-port fitting clips actual Beziers before final incident-shape and arrow certificates',()=>{
  const f=fixture(), options=normalizeOptions({routingPolicy:'dot-corridor'});
  const gate=createDotCorridorGate(f.graph,f.geometry,options,()=>{});
  const seed=gate.prepareEdge(f.logical);assert.ok(seed && seed.endpointClip);
  assert.deepEqual(seed.points[0],f.geometry.nodes[0].center);
  const adapter=router(f,{routingPolicy:'dot-corridor'},{portal:gate});
  const result=adapter.tryEdge(f.logical,f.oldEdge,seed);assert.ok(result,JSON.stringify(adapter.stats));
  assert.equal(adapter.stats.dotSplineClippedEndpoints,1);
  const q=evaluateCurveQuality({...f.geometry,edges:[{...f.oldEdge,...result}]},{tolerance:.001});
  assert.equal(q.rawCurveNodeCollisionCount,0);assert.equal(q.arrowNodeCollisionCount,0);
  assert.ok(!result.paths[0].startsWith(`M${seed.points[0].x},${seed.points[0].y} C`));
});

test('aligned sections preserve the shared final certificate and cannot bypass shape or continuity checks',()=>{
  const f=fixture(),a=point(50,130),b=point(50,80),down={x:0,y:-1};
  f.seed.sections=[{points:[f.seed.points[0],a],startTangent:point(0,0),endTangent:down},
    {points:[a,b],straight:true,startTangent:down,endTangent:down},
    {points:[b,f.seed.points.at(-1)],startTangent:down,endTangent:point(0,0)}];
  const adapter=router(f,{routingPolicy:'dot-corridor',dotSplineStraightPolicy:'aligned'});
  const result=adapter.tryEdge(f.logical,f.oldEdge,f.seed);assert.ok(result);assert.equal(adapter.stats.dotSplineAlignedSections,1);
  const q=evaluateCurveQuality({...f.geometry,edges:[{...f.oldEdge,...result}]},{tolerance:.001});
  assert.equal(q.rawCurveNodeCollisionCount,0);assert.equal(q.arrowNodeCollisionCount,0);
  const gate={acceptCubic:()=>true,acceptCubicPath:()=>false};
  assert.equal(router(f,{routingPolicy:'dot-corridor',dotSplineStraightPolicy:'aligned'},{portal:gate}).tryEdge(f.logical,f.oldEdge,f.seed),null);
  const broken=structuredClone(f.seed);broken.sections[1].points[0]={...broken.sections[1].points[0],x:51};
  assert.equal(router(f,{routingPolicy:'dot-corridor',dotSplineStraightPolicy:'aligned'}).tryEdge(f.logical,f.oldEdge,broken),null);
  const blocked=fixture({obstacles:[circle('middle',50,100,5)]});blocked.seed.sections=f.seed.sections;
  assert.equal(router(blocked,{routingPolicy:'dot-corridor',dotSplineStraightPolicy:'aligned'}).tryEdge(blocked.logical,blocked.oldEdge,blocked.seed),null);
});

test("a bent guide yields proved curved cubics without treating their chords as straight source stems", () => {
  const start = point(50, 160), tip = point(150, 30);
  const f = fixture({ start, tip, obstacles: [circle("near", 80, 95, 20)],
    seedPoints: [start, point(110, 130), point(130, 80), tip] });
  f.oldEdge.paths[0] = "M50,160 C50,160 110,130 110,130 C110,130 130,80 130,80 C130,80 150,36.5 150,36.5";
  f.graph.nodes[2].x = 130; f.graph.nodes[2].y = 95;
  f.graph.nodes.push({ id: "near", index: 3, rank: 1, x: 80, y: 95, width: 40, dummy: false });
  f.graph.layers[1] = [3, 2]; f.graph.rowHeights[1] = 40;
  const options = normalizeOptions({ routingPolicy: "dot-spline", portalPolicy: "rank-plane" });
  const gate = createPortalGate(f.graph, options, () => {}), calls = [];
  const adapter = router(f, {}, { portal: gate, rays: { blocks: (_source, _id, a, b, charge) => { charge(); calls.push([a, b]); return false; } } });
  const replacement = adapter.tryEdge(f.logical, f.oldEdge, f.seed);
  assert.ok(replacement);
  const values = replacement.paths[0].match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g).map(Number);
  let from = point(values[0], values[1]), curved = 0;
  for (let i = 2; i < values.length; i += 6) {
    const first = point(values[i], values[i + 1]), second = point(values[i + 2], values[i + 3]), end = point(values[i + 4], values[i + 5]);
    const cross = p => (p.x - from.x) * (end.y - from.y) - (p.y - from.y) * (end.x - from.x);
    if (Math.abs(cross(first)) + Math.abs(cross(second)) > 1e-6) {
      curved++;
      assert.ok(calls.every(([a, b]) => !(a.x === from.x && a.y === from.y && b.x === end.x && b.y === end.y)),
        "A curved cubic's endpoint chord must not become a source-ray collision test");
    }
    from = end;
  }
  assert.ok(curved > 0);
  const quality = evaluateCurveQuality({ ...f.geometry, edges: [{ ...f.oldEdge, ...replacement }] }, { tolerance: .001 });
  assert.equal(quality.incomplete, false); assert.equal(quality.rawCurveNodeCollisionCount, 0); assert.equal(quality.arrowNodeCollisionCount, 0);
});

test("an ellipse bounding-box corner is not a false shape collision, while arrow-only intrusion is rejected", () => {
  // y=x+40 touches the ellipse's upper-left bounding-box corner (80,120),
  // but stays sqrt(800) from its center, outside radius20.
  const f = fixture({ start: point(160, 200), tip: point(40, 80), obstacles: [circle("near", 100, 100, 20)] });
  const adapter = router(f), accepted = adapter.tryEdge(f.logical, f.oldEdge, f.seed);
  assert.ok(accepted);
  const arrow = fixture({ obstacles: [circle("wing", 52.8, 35.9, .3)] }), blocked = router(arrow);
  assert.equal(blocked.tryEdge(arrow.logical, arrow.oldEdge, arrow.seed), null);
  assert.equal(blocked.stats.dotSplineRejectedArrow, 1);
});

test("complete portal, source-ray and finite proof limits are mandatory even after fitting", () => {
  const missing = fixture(), wholeGate = router(missing, {}, { portal: { acceptCubic: () => true, acceptCubicPath: () => false } });
  assert.equal(wholeGate.tryEdge(missing.logical, missing.oldEdge, missing.seed), null);
  assert.ok(wholeGate.stats.dotSplineRejectedPortal > 0);
  const overlap = fixture(), blocked = router(overlap, {}, { rays: { blocks: () => true } });
  assert.equal(blocked.tryEdge(overlap.logical, overlap.oldEdge, overlap.seed), null);
  assert.ok(blocked.stats.dotSplineRejectedSourceRay > 0);
  const deep = fixture(), bounded = router(deep, { dotSplineProofDepth: 1, visibilityCellSize: 1 });
  assert.equal(bounded.tryEdge(deep.logical, deep.oldEdge, deep.seed), null);
  assert.ok(bounded.stats.dotSplineUnprovedDepth > 0);
});

test("route/shared quotas and original callback errors retain the prior route without partial mutation", () => {
  const f = fixture(); freeze(f.geometry); freeze(f.seed); const prior = JSON.stringify(f.geometry);
  const local = router(f, { maxDotSplineRouteWork: 0 });
  assert.equal(local.tryEdge(f.logical, f.oldEdge, f.seed), null); assert.equal(local.stats.dotSplineRouteBudgetFallback, 1);
  const total = router(f, { maxDotSplineWork: 0 });
  assert.equal(total.tryEdge(f.logical, f.oldEdge, f.seed), null); assert.equal(total.stats.dotSplineSearchTruncated, true);
  assert.equal(total.stats.dotSplineSearchTruncatedReason, "maxDotSplineWork");
  assert.equal(total.tryEdge(f.logical, f.oldEdge, f.seed), null); assert.equal(total.stats.dotSplineSkippedSearchBudget, 1);
  const cause = new Error("underlying worker cause"), original = new Error("shared query failure", { cause });
  const failed = router(f, {}, { query: () => { throw original; } });
  assert.throws(() => failed.tryEdge(f.logical, f.oldEdge, f.seed), error => error === original && error.cause === cause);
  assert.equal(JSON.stringify(f.geometry), prior);
  const wrong = structuredClone(f.seed); wrong.points[0].x += 1;
  assert.equal(router(f).tryEdge(f.logical, f.oldEdge, wrong), null);
  assert.throws(() => router(f).tryEdge({ ...f.logical, original: { ...f.logical.original, id: "wrong" } }, f.oldEdge, f.seed),
    error => error.code === "AIG_FAST_DOT_SPLINE_ROUTE_INPUT");
});

test("terminal trimming splits the actual cubic and rejects a too-short final interval", () => {
  const cubics = freeze([{ start: point(0, 100), first: point(0, 80), second: point(60, 20), end: point(60, 0) }]);
  const before = JSON.stringify(cubics), trimmed = trimDotSplineArrow(cubics, 6.5, () => {});
  assert.ok(trimmed); assert.equal(JSON.stringify(cubics), before);
  assert.deepEqual(trimmed.tip, cubics[0].end); assert.equal(trimmed.cubics.length, 1);
  assert.deepEqual(trimmed.cubics[0].end, trimmed.base);
  assert.ok(Math.abs(Math.hypot(trimmed.tip.x - trimmed.base.x, trimmed.tip.y - trimmed.base.y) - 6.5) < 1e-10);
  assert.notDeepEqual(trimmed.cubics[0].second, cubics[0].second, "Truncation must split the curve, not only replace its endpoint");
  assert.equal(trimDotSplineArrow([{ start: point(0, 1), first: point(0, 1), second: point(0, 0), end: point(0, 0) }], 6.5, () => {}), null);
});

test("corridor arrow clipping backs across short terminal cubics without changing the retained curve", () => {
  const line = (a,b) => ({ start: point(0,a),first: point(0,a),second: point(0,b),end: point(0,b) });
  const cubics = freeze([line(100,30),line(30,2),line(2,1),line(1,0)]), before=JSON.stringify(cubics);
  assert.equal(trimDotSplineArrow(cubics,6.5,()=>{}),null,"Legacy policy retains its result");
  const trimmed=trimDotSplineArrow(cubics,6.5,()=>{},true);
  assert.ok(trimmed); assert.equal(trimmed.removedTerminalCubics,2); assert.equal(trimmed.cubics.length,2);
  assert.equal(trimmed.cubics[0],cubics[0]); assert.deepEqual(trimmed.tip,point(0,0));
  assert.ok(Math.abs(trimmed.base.y-6.5)<1e-10); assert.deepEqual(trimmed.direction,point(0,-1));
  assert.equal(JSON.stringify(cubics),before);
  const broken=structuredClone(cubics);broken[2].end.x=1;
  assert.equal(trimDotSplineArrow(broken,6.5,()=>{},true),null,"Disconnected suffix is rejected");
  assert.equal(trimDotSplineArrow([line(2,1),line(1,0)],6.5,()=>{},true),null,"Whole route shorter than arrow is rejected");
  const cause=new Error('underlying trim cause'),original=new Error('owner trim budget',{cause});
  let count=0;
  assert.throws(()=>trimDotSplineArrow(cubics,6.5,()=>{if(++count===3)throw original;},true),error=>error===original&&error.cause===cause);
});
