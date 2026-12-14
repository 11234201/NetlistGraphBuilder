import { escapeHtml as h } from "./html.js";
import { getViewportHost } from "./viewport_host.js";
import { analysisRange, analysisStatusText, analysisPagerTarget } from "./analysis_display.js";
import { renderReconvergenceConnections } from "./netlist_reconvergence_connections.js";

export const NETLIST_ANALYSIS_PAGE_SIZE = 12;
const button = (action, label, disabled = false) =>
  `<button class="mini-button" type="button" data-recon-action="${h(action)}"${disabled ? " disabled" : ""}>${h(label)}</button>`;
const select = (result, scope, selected) => `<button class="recon-result" type="button" data-recon-result="${h(result.id)}" aria-pressed="${result.id === selected}">
  <span>${h(label(scope, result.stemId))}</span><span class="recon-arrow">→</span><span>${h(label(scope, result.mergeId))}</span></button>`;
const label = (scope, id) => scope.displayNodes.get(id)?.label || id;
function renderPages(host, markup) {
  const active = host.ownerDocument?.activeElement;
  const pager = active?.closest?.("[data-recon-page]");
  const group = pager && host.contains(pager) && pager.dataset.reconPage;
  const ordinal = group && [...pager.querySelectorAll("button")].indexOf(active);
  host.innerHTML = markup;
  if (group) {
    const restored = [...host.querySelectorAll("[data-recon-page]")].find(el => el.dataset.reconPage === group);
    analysisPagerTarget([...(restored?.querySelectorAll("button") || [])], ordinal)?.focus({ preventScroll: true });
  }
}
function page(items, number, render, key) {
  const { page: current, pages, start, end } = analysisRange(items.length, number, NETLIST_ANALYSIS_PAGE_SIZE);
  const rows = items.slice(start, end).map(render).join("");
  const title = { list: "Results", related: "Related results", detail: "All connections", path0: "Path 1", path1: "Path 2" }[key];
  const paging = pages > 1 ? `<nav class="recon-actions" aria-label="${title} pages" data-recon-page="${h(key)}" data-current-page="${current + 1}" data-page-count="${pages}">${button(key + "-", "Previous", current === 0)} ${current + 1} / ${pages} ${button(key + "+", "Next", current === pages - 1)}</nav>` : "";
  return rows + paging;
}

export function renderNetlistReconvergence({ panel, detail }, record, compare, side, { inspecting, object } = {}) {
  const metadata = detail.dataset || {};
  delete metadata.resultKey;
  delete metadata.summary;
  metadata.side = side;
  const tabs = compare ? `<div class="recon-actions">${button("left", "Side A", side === "left")}${button("right", "Side B", side === "right")}</div>` : "";
  const heading = `<h2>Reconvergence</h2>${tabs}`;
  if (!record?.scope) {
    panel.innerHTML = heading + `<p>${h(record?.scopeError || "No committed logic in this view.")}</p>` +
      (record?.scopeError ? button("retry-scope", "Retry") : "");
    renderPages(detail, relatedResults(object)); return;
  }
  const { manager, scope, context, selected, pageIndex, detailPage } = record;
  const state = manager.read(), category = state.data?.reconvergence;
  const settled = ["complete", "partial"].includes(state.status);
  const results = settled ? category?.results || [] : [];
  const reasons = category?.reasons?.join(", ") || "";
  const result = results.find((item) => item.id === selected);
  const view = compare ? (side === "left" ? "Side A" : "Side B") + " · " : "";
  const occurrence = context.occurrencePath?.length ? " · " + context.occurrencePath.join("/") : "";
  const summary = `${view}${context.unitId}${occurrence} · ${context.graph.view?.mode || "whole"}${context.graph.path ? " · Path" : ""} · ${scope.visibleCount} visible nodes`;
  const endpoints = result && `${label(scope, result.stemId)} → ${label(scope, result.mergeId)}`;
  const status = analysisStatusText(state.status);
  const offPage = result && pageIndex !== record.selectedPage;
  const count = settled ? " · " + results.length + (results.length === 1 ? " result" : " results") +
    (state.status === "partial" ? " found" : "") : "";
  renderPages(panel, heading + `<p class="recon-scope">${h(summary)}</p>
    <div class="recon-status-row"><span role="status" data-recon-status="${h(state.status)}">${h(status)}${count}</span>
    ${state.status === "running" ? button("cancel", "Cancel") : button("run", "Run again")}</div>` +
    (state.error || reasons ? `<p class="recon-note">${h(state.error || reasons)}</p>` : "") +
    (result && !inspecting ? `<div class="recon-actions">Highlighted · ${h(endpoints)} ${button("clear", "Clear")}</div>` : "") +
    (offPage ? button("reveal", "Show current result") : "") +
    (results.length ? page(results, pageIndex, (item) => select(item, scope, selected), "list") :
      settled ? "<p>No reconvergence found in the analyzed portion of this view.</p>" : ""));
  const sections = [];
  if (result && inspecting) {
    metadata.resultKey = JSON.stringify([record.analysisScopeId, selected]);
    metadata.summary = view + endpoints;
    const rows = [], pathPage = record.pathPage;
    result.paths.forEach((path, i) => {
      const wires = path.edgeIds.filter((id) => scope.displayEdges.has(id));
      rows.push(`<section class="recon-path" data-path-branch="${i}"><h4>Path ${i + 1} <small>· ${path.depth} gates · ${wires.length} edges</small></h4>` +
        page(wires, pathPage[i], (id) => wireRow(scope, id), "path" + i) + "</section>");
    });
    const objectName = detail.ownerDocument?.querySelector?.("#netlistObjectDetails [data-selection-label]")?.textContent;
    const objectPrefix = compare && object ? (object.side === "left" ? "A · " : "B · ") + object.context.unitId + " · " : "";
    sections.push(`<p class="recon-scope">${h(summary)}</p><h3>${h(endpoints)}</h3>
      <div class="recon-actions">${button("locate", "Locate")}${button("clear", "Clear")}${button("back", "Back to " + (objectName ? objectPrefix + objectName : "object"))}</div>${rows.join("")}` +
      renderReconvergenceConnections({ scope, result, state, expanded: record.expanded,
        retry: button("retry-detail", "Retry detail"),
        renderPage: ids => page(ids, detailPage, id => wireRow(scope, id), "detail") }));
  }
  renderPages(detail, inspecting ? sections.join("") : relatedResults(object));
}

function relatedResults(object) {
  if (!object?.nodeId || !object.scope) return "";
  const related = object.related?.get(object.nodeId) || [];
  const status = object.manager.read().status;
  const complete = status === "complete", settled = complete || status === "partial";
  const count = settled ? related.length + (complete ? "" : " found · partial") : analysisStatusText(status);
  return `<h3>Related reconvergence · ${h(label(object.scope, object.nodeId))}</h3>
    <p class="recon-scope">Witnesses in the visible view · ${h(count)}</p>` +
    page(related, object.relatedPage, item => select(item, object.scope, object.selected), "related");
}

function wireRow(scope, id) {
  const wire = scope.displayEdges.get(id);
  return `<div class="recon-wire">${h(wire.label)}${scope.unrouted.has(wire.net) ? " (not routed)" : ""}</div>`;
}

function reconvergenceRoles(record) {
  const { manager, scope, selected } = record;
  const state = manager.read();
  if (!["complete", "partial"].includes(state.status)) return null;
  const result = state.data?.reconvergence.results.find((item) => item.id === selected);
  if (!result) return null;
  const nodes = new Map(), edges = new Map();
  function mark(map, id, role) {
    const previous = map.get(id);
    map.set(id, previous && previous !== role && previous !== "region" ? "shared" : role);
  }
  const collect = (path, role) => {
    for (const id of path.nodeIds) mark(nodes, scope.displayNodes.get(id).id, role);
    for (const id of path.edgeIds) {
      const wire = scope.displayEdges.get(id);
      if (wire) for (const displayed of (scope.hubs.get(wire.id) || [wire.id])) mark(edges, displayed, role);
    }
  };
  if (state.detail) collect(state.detail, "region");
  result.paths.forEach((path, i) => collect(path, i ? "b" : "a"));
  function edgeRole(ids) {
    const roles = new Set(ids.map(id => edges.get(id)).filter(Boolean));
    if (roles.has("a") && roles.has("b")) roles.add("shared");
    return ["shared", "a", "b", "region"].find(role => roles.has(role));
  }
  return { nodes, edgeRole };
}

// Capture the highlight once. Decorate each SVG primitive as it is serialized
// instead of parsing a second complete SVG tree into the live document.
export function withReconvergenceExport(scene, record) {
  const roles = reconvergenceRoles(record);
  if (!roles) return scene;
  const routes = new Map();
  let offset = 0;
  for (const route of record.context.graph.wireRoutes || []) {
    routes.set(route.id, { offset, segments: route.segments });
    offset += route.segments.length;
  }
  const mark = (item, role) => role
    ? { ...item, attributes: { ...item.attributes, "data-recon-role": role } } : item;
  return { ...scene,
    readNodes: (start, end) => scene.readNodes(start, end).map(node =>
      mark(node, roles.nodes.get(node.attributes["data-node-id"]))),
    readEdges: (start, end) => scene.readEdges(start, end).map((edge, index) => {
      const route = routes.get(edge.attributes["data-wire-route-id"]);
      const ids = route?.segments[start + index - route.offset]?.logicalEdgeIds || [edge.attributes["data-edge-id"]];
      return mark(edge, roles.edgeRole(ids));
    })
  };
}

export function highlightNetlistReconvergence(mount, record) {
  for (const element of mount.querySelectorAll("[data-recon-role]")) element.removeAttribute("data-recon-role");
  const publish = groups => getViewportHost(mount)?.setHighlights({ groups });
  const roles = reconvergenceRoles(record);
  if (!roles) { publish([]); return; }
  const { context } = record;
  const { nodes, edgeRole } = roles;
  const groups = new Map(["region", "a", "b", "shared"].map(role => [role,
    { groupClass: "recon-path-" + role, nodeIds: [], wireIds: [] }]));
  for (const [id, role] of nodes) groups.get(role).nodeIds.push(id);
  // Physical segments can carry both witnesses. Resolve that domain meaning
  // once, so Canvas receives presentation groups without interpreting paths.
  if (context.graph.wireRoutes?.length) {
    for (const route of context.graph.wireRoutes) for (const [index, segment] of route.segments.entries()) {
      const role = edgeRole(segment.logicalEdgeIds || route.logicalEdgeIds || []);
      if (role) groups.get(role).wireIds.push(segment.id || `${route.id}:${index}`);
    }
  } else {
    for (const edge of context.graph.edges || []) {
      const role = edgeRole(edge.logicalEdgeIds || [edge.id]);
      if (role) groups.get(role).wireIds.push(edge.id);
    }
  }
  for (const element of mount.querySelectorAll("[data-node-id]")) {
    const role = nodes.get(element.dataset.nodeId);
    if (role) element.dataset.reconRole = role;
  }
  // Individual segments own a subset of a physical net's logical edges.
  const routes = new Map((context.graph.wireRoutes || []).map((route) => [route.id, { route, next: 0 }]));
  for (const element of mount.querySelectorAll(".edge")) {
    const group = routes.get(element.dataset.wireRouteId);
    const ids = group?.route.segments[group.next++]?.logicalEdgeIds || [element.dataset.edgeId];
    const role = edgeRole(ids);
    if (role) element.dataset.reconRole = role;
  }
  publish([...groups.values()]);
}
