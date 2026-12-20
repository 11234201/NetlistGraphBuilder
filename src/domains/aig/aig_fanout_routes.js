import { quoteDot as quote } from "./dot_attributes.js";

// dot expands each long edge into one virtual node per intermediate rank.
// Budget that expansion per driver and polarity, not by overall graph size.
// Eight leaves amortize the long spline while keeping the terminal branches
// short and limiting repeated geometry in the live scene and exported SVG.
export const AIG_FANOUT_POLICY = Object.freeze({ directRankCrossings: 8192, leavesPerBranch: 8 });

export function prepareAigFanout(model) {
  const { directRankCrossings, leavesPerBranch } = AIG_FANOUT_POLICY;
  if (model.edges.length * model.nodes.length <= directRankCrossings) return null;
  const levels = new Map(model.nodes.map(node => [node.id, node.level]));
  // PI arrival offsets can leave large gaps. Only occupied rows cost work.
  const ranks = new Map([...new Set(levels.values())].sort((a, b) => a - b).map((level, i) => [level, i]));
  const rank = id => ranks.get(levels.get(id));
  const groups = new Map();
  for (const edge of model.edges) {
    const span = rank(edge.target) - rank(edge.source) - 1;
    if (!(span >= 1)) continue;
    const key = edge.source + ":" + Number(edge.inverted);
    if (!groups.has(key)) groups.set(key, { crossings: 0, edges: [] });
    const group = groups.get(key);
    group.crossings += span;
    group.edges.push(edge);
  }
  const routes = new Map(), stems = new Map(), helpers = [];
  const eligible = [...groups.keys()].filter(key => {
    const { crossings, edges } = groups.get(key);
    return crossings > directRankCrossings && edges.length >= leavesPerBranch;
  });
  for (const key of eligible.sort()) {
    const { edges } = groups.get(key);
    edges.sort((a, b) => rank(a.target) - rank(b.target) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    // Keep the nearest sink directly connected, including when every load
    // skips a rank. A used constant must remain visible to both projectors.
    for (let i = 1; i + 1 < edges.length; i += leavesPerBranch) {
      const { source } = edges[i];
      const point = "fork:" + stems.size;
      const stem = point + ":stem";
      stems.set(stem, { point, source });
      helpers.push(quote(point) + " [shape=point, width=0, height=0, label=\"\", id=" + quote(point) + "];",
        quote(source) + " -> " + quote(point) + " [headclip=false, arrowhead=none, id=" + quote(stem) + "];");
      for (const edge of edges.slice(i, i + leavesPerBranch)) {
        routes.set(edge.id, { target: edge.target, point, stem });
      }
    }
  }
  if (!routes.size) return null;
  const edges = model.edges.map(edge => routes.has(edge.id) ? { ...edge, source: routes.get(edge.id).point } : edge);
  return { projected: { ...model, edges }, helpers: helpers.join("\n"), plan: { stems, routes } };
}

function requireRoute(ok, id) {
  if (!ok) throw Object.assign(new Error("Incomplete Graphviz fanout geometry for " + id), {
    code: "aig.fanout.geometry", diagnostic: { objectId: id }
  });
}

function curve(edge, id) {
  const curves = edge?._draw_?.filter(command => command.op === "b" || command.op === "B");
  const points = curves?.[0]?.points;
  requireRoute(curves?.length === 1 && points?.length >= 4 && points.length % 3 === 1, id);
  return points;
}

// Reconnect the raw drawing commands before the domain-neutral converter.
// Keep each original edge's ID, head, arrow, style and independently routed
// end segment. Neither layout-only points nor extra edges reach the scene.
export function restoreAigFanout(json, plan) {
  if (!plan) return json;
  requireRoute(Array.isArray(json?.objects) && Array.isArray(json.edges), plan.routes.keys().next().value);
  const nodes = new Map(json.objects.filter(item => item.pos !== undefined).map(item => [item.id, item]));
  const stems = new Map(), points = new Set();
  for (const edge of json.edges) {
    const spec = plan.stems.get(edge.id);
    if (!spec) continue;
    const point = nodes.get(spec.point);
    requireRoute(typeof point?.pos === "string" && !stems.has(edge.id) && edge.head === point._gvid &&
      edge.tail === nodes.get(spec.source)?._gvid, edge.id);
    const center = point.pos.split(",").map(Number);
    requireRoute(center.length === 2 && center.every(Number.isFinite), edge.id);
    stems.set(edge.id, { tail: edge.tail, center, path: curve(edge, edge.id) });
    points.add(spec.point);
  }
  const remaining = new Set(plan.routes.keys());
  const edges = [];
  for (const edge of json.edges) {
    if (stems.has(edge.id)) continue;
    const route = plan.routes.get(edge.id);
    if (!route) { edges.push(edge); continue; }
    const stem = stems.get(route.stem);
    requireRoute(stem && remaining.has(edge.id) && edge.tail === nodes.get(route.point)._gvid &&
      edge.head === nodes.get(route.target)?._gvid && edge._hdraw_?.length, edge.id);
    remaining.delete(edge.id);
    // Graphviz leaves a small gap at the point even with clipping disabled.
    // A cubic through its center keeps a continuous stroke and dash phase.
    const path = [...stem.path, stem.center, stem.center, ...curve(edge, edge.id)];
    edges.push({ ...edge, tail: stem.tail, _draw_: [{ op: "b", points: path }] });
  }
  requireRoute(!remaining.size, remaining.values().next().value);
  return { ...json, objects: json.objects.filter(item => !points.has(item.id)), edges };
}
