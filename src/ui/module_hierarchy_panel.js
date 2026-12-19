import { escapeAttr, escapeHtml } from "./html.js";

export function renderModuleHierarchyPanel(roots, currentModuleName, options = {}) {
  if (!roots?.length) return `<div class="module-hierarchy-empty">${escapeHtml(options.emptyMessage || "No modules")}</div>`;
  const truncated = roots.truncated
    ? '<div class="module-hierarchy-truncated">Hierarchy truncated at the configured display limit.</div>'
    : "";
  const { pair, currentOccurrenceContext } = options;
  const toolbar = pair ? renderPair(pair) : "";
  return `${toolbar}<ul class="module-hierarchy-tree">${roots.map(node => renderNode(node, currentModuleName, currentOccurrenceContext, pair)).join("")}</ul>${truncated}`;
}

function renderPair(pair) {
  const choice = (label, node) => {
    const path = node ? [node.rootModuleName, ...node.canonicalOccurrencePath].join(" / ") : "Choose an instance";
    return `<span title="${escapeAttr(path)}"><b>${label}</b> ${escapeHtml(path)}</span>`;
  };
  return `<div class="hierarchy-compare">${choice("A", pair.left)}${choice("B", pair.right)}
    <button type="button" class="module-hierarchy-load" data-hierarchy-compare="apply"${pair.left && pair.right ? "" : " disabled"}>Compare instances</button></div>`;
}

export function filterModuleHierarchy(roots, query) {
  const normalizedQuery = String(query || "").trim().toLocaleLowerCase();
  if (!normalizedQuery || !roots?.length) return roots;
  const filtered = roots.map((node) => filterNode(node, normalizedQuery)).filter(Boolean);
  Object.defineProperty(filtered, "truncated", { value: Boolean(roots.truncated), enumerable: false });
  return Object.freeze(filtered);
}

export function getModuleHierarchyTarget(event) {
  return event.target.closest?.("[data-module-hierarchy-name]")?.dataset.moduleHierarchyName || null;
}

function renderNode(node, currentModuleName, currentOccurrenceContext, pair) {
  const current = node.moduleName === currentModuleName && matchesOccurrence(node, currentOccurrenceContext);
  const label = node.instanceLabel
    ? `${node.instanceLabel} : ${node.moduleLabel}`
    : node.moduleLabel;
  const canonicalPath = node.canonicalOccurrencePath?.join("/") || "";
  const rootModuleName = node.rootModuleName || node.moduleName;
  const pathLabel = [rootModuleName, ...node.canonicalOccurrencePath || []].join(" / ");
  const identity = (node.providerChildren ? "" : " data-module-hierarchy-local") +
    ` data-module-hierarchy-path-json="${escapeAttr(JSON.stringify(node.canonicalOccurrencePath || []))}" data-module-hierarchy-root-json="${escapeAttr(JSON.stringify(rootModuleName))}"`;
  const button = `<button type="button" class="module-hierarchy-link${current ? " is-current" : ""}" data-module-hierarchy-name="${escapeAttr(node.moduleName)}" data-module-hierarchy-id="${escapeAttr(node.id)}" data-module-hierarchy-path="${escapeAttr(canonicalPath)}" data-module-hierarchy-root="${escapeAttr(rootModuleName)}"${identity} title="${escapeAttr(pathLabel)}"${current ? ' aria-current="page"' : ""}>${escapeHtml(label)}${node.cycle ? ' <span class="module-hierarchy-cycle">cycle</span>' : ""}</button>`;
  const state=node.providerChildren;
  const action = state && (state.canLoad || state.hasMore || state.loading)
    ? `<button type="button" class="module-hierarchy-load" data-provider-hierarchy-action="${state.hasMore ? "more" : "expand"}" data-provider-hierarchy-root-json="${escapeAttr(JSON.stringify(rootModuleName))}" data-provider-hierarchy-path-json="${escapeAttr(JSON.stringify(node.canonicalOccurrencePath || []))}"${state.loading ? " disabled" : ""} aria-label="${escapeAttr((state.hasMore ? "Load more instances in " : "Expand ") + pathLabel)}">${state.loading ? "Loading…" : state.failed ? "Retry" : state.hasMore ? "Load more" : "Expand"}</button>`
    : "";
  const picks = pair && state && node.canonicalOccurrencePath.length && !node.cycle
    ? ["left", "right"].map((side, i) => {
      const label = i ? "B" : "A";
      const title = "Choose " + pathLabel + " for " + label;
      return `<button type="button" data-hierarchy-compare="${side}" data-hierarchy-node="${escapeAttr(node.id)}" aria-pressed="${pair[side]?.id === node.id}" title="${escapeAttr(title)}" aria-label="${escapeAttr(title)}">${label}</button>`;
    }).join("") : "";
  const row = picks ? `<div class="hierarchy-instance">${button}${picks}</div>` : button;
  const children = node.children.length
    ? `<ul>${node.children.map(child => renderNode(child, currentModuleName, currentOccurrenceContext, pair)).join("")}</ul>`
    : "";
  const truncated = node.truncated
    ? '<span class="module-hierarchy-truncated">More instances omitted</span>'
    : "";
  return `<li>${action}${row}${children}${truncated}</li>`;
}

export function readHierarchyIdentity(dataset, prefix = "moduleHierarchy") {
  const root = JSON.parse(dataset[`${prefix}RootJson`]), path = JSON.parse(dataset[`${prefix}PathJson`]);
  if (typeof root !== "string" || !root || !Array.isArray(path) || path.length > 64 ||
      path.some(part => typeof part !== "string" || !part)) {
    throw Object.assign(new Error("Invalid hierarchy identity"), {
      code: "moduleHierarchyLocal" in dataset ? "hierarchy.invalid-identity" : "provider.hierarchy-invalid-identity"
    });
  }
  return { rootModuleName: root, occurrencePath: path };
}

function matchesOccurrence(node, context) {
  if (!context) return true;
  const path = context.occurrencePath || [];
  const nodePath = node.canonicalOccurrencePath || [];
  return (context.rootModuleName || null) === (node.rootModuleName || node.moduleName) &&
    path.length === nodePath.length && path.every((segment, index) => segment === nodePath[index]);
}

function filterNode(node, query) {
  const matchesSelf = [node.moduleName, node.moduleLabel, node.instanceName, node.instanceLabel]
    .some((value) => String(value || "").toLocaleLowerCase().includes(query));
  const matchingChildren = node.children.map((child) => filterNode(child, query)).filter(Boolean);
  if (!matchesSelf && matchingChildren.length === 0) return null;
  return Object.freeze({
    ...node,
    children: matchesSelf ? node.children : Object.freeze(matchingChildren)
  });
}
