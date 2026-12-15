import { escapeHtml as h } from "./html.js";
import { getViewportHost } from "./viewport_host.js";
import { analysisStatusText, hasAnalysisResults } from "./analysis_display.js";
import { renderReconvergenceConnections } from "./netlist_reconvergence_connections.js";
import { renderReconvergenceRegions } from "./netlist_reconvergence_regions.js";

import { attachResults, resultHost, NETLIST_ANALYSIS_PAGE_SIZE } from "./reconvergence_lists.js";
export { NETLIST_ANALYSIS_PAGE_SIZE };
const button = (action, label, disabled = false) =>
  `<button class="mini-button" type="button" data-recon-action="${h(action)}"${disabled ? " disabled" : ""}>${h(label)}</button>`;
const select = (result, scope, selected) => `<button class="recon-result" type="button" data-recon-result="${h(result.id)}" aria-pressed="${result.id === selected}">
  <span>${h(label(scope, result.stemId))}</span><span class="recon-arrow">→</span><span>${h(label(scope, result.mergeId))}</span></button>`;
const label = (scope, id) => scope.displayNodes.get(id)?.label || id;

export function focusReconvergenceResult(panel) {
  const row = panel.querySelector('[data-recon-result][aria-pressed="true"]');
  row?.focus({ preventScroll: true });
  row?.scrollIntoView({ block: "center", inline: "nearest" });
}

function wiresSection(detail, record, key, label, build) {
  const { scope } = record;
  const render = id => wireRow(scope, id);
  let items;
  const html = build(ids => {
    items = ids;
    return resultHost(detail, record, key, ids, render);
  });
  if (!items?.length || !detail.getBoundingClientRect) return html;
  return { html, attach() {
    attachResults(detail, record, key, items, {
      label, render, estimate: 25, restore: false,
      textAt: items.length > 8 ? i => items[i] + " " + scope.displayEdges.get(items[i]).label : undefined
    });
  } };
}

export function renderNetlistReconvergence({ panel, detail }, record, compare, side, { inspecting, object }) {
  const tabs = compare ? `<div class="recon-actions">${button("left", "Side A", side === "left")}${button("right", "Side B", side === "right")}</div>` : "";
  const heading = `<h2>Reconvergence</h2>${tabs}`;
  if (!record?.scope) {
    const status = `<p>${h(record?.scopeError || "No committed logic in this view.")}</p>` +
      (record?.scopeError ? button("retry-scope", "Retry") : "");
    renderReconvergenceRegions(panel, { heading, status, actions: "", list: "" });
    return renderRelated(detail, object);
  }
  const { manager, scope, context, selected, pages, expanded } = record;
  const state = manager.read(), category = state.data?.reconvergence;
  const settled = hasAnalysisResults(state.status);
  const results = settled ? category?.results || [] : [];
  const reasons = category?.reasons?.join(", ") || "";
  const index = selected ? results.findIndex(item => item.id === selected) : -1;
  const result = results[index];
  const view = compare ? (side === "left" ? "Side A" : "Side B") + " · " : "";
  const occurrence = context.occurrencePath?.length ? " · " + context.occurrencePath.join("/") : "";
  const summary = `${view}${context.unitId}${occurrence} · ${context.graph.view?.mode || "whole"}${context.graph.path ? " · Path" : ""} · ${scope.visibleCount} visible nodes`;
  const endpoints = result && `${label(scope, result.stemId)} → ${label(scope, result.mergeId)}`;
  const status = analysisStatusText(state.status);
  const count = settled ? " · " + results.length + (results.length === 1 ? " result" : " results") +
    (state.status === "partial" ? " found" : "") : "";
  renderReconvergenceRegions(panel, {
    heading,
    status: `<p class="recon-scope">${h(summary)}</p>
    <div class="recon-status-row"><span role="status" data-recon-status="${h(state.status)}">${h(status)}${count}</span>
    ${state.status === "running" ? button("cancel", "Cancel") : button("run", "Run again")}</div>` +
      (state.error || reasons ? `<p class="recon-note">${h(state.error || reasons)}</p>` : ""),
    actions: result && !inspecting ? `<div class="recon-actions">Highlighted · ${h(endpoints)} ${button("clear", "Clear")}</div>` : "",
    list: results.length ? resultHost(panel, record, "list", results, item => select(item, scope, selected)) :
      settled ? "<p>No reconvergence found in the analyzed portion of this view.</p>" : ""
  });
  if (results.length) attachResults(panel, record, "list", results, {
    label: "Results", placeholder: "Filter stem or merge…", selectedIndex: index, revealLabel: "Show current result",
    render: item => select(item, scope, record.selected),
    textAt: i => {
      const { stemId, mergeId } = results[i];
      return [label(scope, stemId), label(scope, mergeId), stemId, mergeId].join(" ");
    }
  });
  if (!result || !inspecting) return renderRelated(detail, object);

  const metadata = detail.dataset;
  const key = JSON.stringify([record.analysisScopeId, selected]);
  if (metadata.resultKey !== key) metadata.resultKey = key;
  if (metadata.summary !== view + endpoints) metadata.summary = view + endpoints;
  const objectName = detail.ownerDocument.querySelector("#netlistObjectDetails [data-selection-label]")?.textContent;
  const objectPrefix = compare && object ? (object.side === "left" ? "A · " : "B · ") + object.context.unitId + " · " : "";
  const back = button("back", "Back to " + (objectName ? objectPrefix + objectName : "object"));
  const title = `<p class="recon-scope">${h(summary)}</p><h3>${h(endpoints)}</h3>
    <div class="recon-actions">${button("locate", "Locate")}${button("clear", "Clear")}${back}</div>`;
  const regions = { result: title };
  result.paths.forEach((path, i) => {
    const key = "path" + i;
    regions[key] = {
      inputs: [scope, path, detail.getBoundingClientRect ? null : pages[key]],
      render() {
        const wires = path.edgeIds.filter(id => scope.displayEdges.has(id));
        return wiresSection(detail, record, key, "Path " + (i + 1), list =>
          `<section class="recon-path" data-path-branch="${i}"><h4>Path ${i + 1} <small>· ${path.depth} gates · ${wires.length} edges</small></h4>` +
          list(wires) + "</section>");
      }
    };
  });
  regions.union = {
    inputs: [scope, result, state.status, state.detailStatus, state.detailError, state.detail, expanded,
      detail.getBoundingClientRect ? null : pages.detail],
    render: () => wiresSection(detail, record, "detail", "All connections", renderPage =>
      renderReconvergenceConnections({ scope, result, state, expanded,
        retry: button("retry-detail", "Retry detail"), renderPage }))
  };
  renderReconvergenceRegions(detail, regions);
}

function renderRelated(detail, object) {
  delete detail.dataset.resultKey;
  delete detail.dataset.summary;
  if (!object?.nodeId || !object.scope) return renderReconvergenceRegions(detail, {});
  const related = object.related?.get(object.nodeId) || [];
  const status = object.manager.read().status;
  const count = hasAnalysisResults(status) ? related.length + (status === "partial" ? " found · partial" : "") : analysisStatusText(status);
  renderReconvergenceRegions(detail, {
    object: `<h3>Related reconvergence · ${h(label(object.scope, object.nodeId))}</h3>
      <p class="recon-scope">Witnesses in the visible view · ${h(count)}</p>`,
    related: related.length ? resultHost(detail, object, "related", related,
      item => select(item, object.scope, object.selected)) : ""
  });
  if (related.length) attachResults(detail, object, "related", related, {
    label: "Related results", selectedIndex: related.findIndex(item => item.id === object.selected),
    render: item => select(item, object.scope, object.selected), revealLabel: "Show current result",
    textAt: related.length > 8 ? i => {
      const { stemId, mergeId } = related[i];
      return [label(object.scope, stemId), label(object.scope, mergeId), stemId, mergeId].join(" ");
    } : undefined
  });
}

function wireRow(scope, id) {
  const wire = scope.displayEdges.get(id);
  return `<div class="recon-wire">${h(wire.label)}${scope.unrouted.has(wire.net) ? " (not routed)" : ""}</div>`;
}

function reconvergenceRoles(record) {
  const { manager, scope, selected } = record;
  const state = manager.read();
  if (!selected || !hasAnalysisResults(state.status)) return null;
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
