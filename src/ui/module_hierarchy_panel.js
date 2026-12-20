import { escapeAttr, escapeHtml } from "./html.js";

export function renderModuleHierarchyPanel(roots, currentModuleName, options = {}) {
  const scope = roots?.truncated ? "Hierarchy truncated. Only listed instances are included."
    : options.unloaded ? "Only loaded instances are included. Expand branches to see more." : "";
  const notice = scope ? `<div class="module-hierarchy-truncated">${scope}
    <button type="button" class="module-hierarchy-load" data-hierarchy-search${options.query?.trim() ? "" : " hidden"}>Search design</button></div>` : "";
  if (!roots?.length) return `<div class="module-hierarchy-empty">${escapeHtml(options.emptyMessage || "No modules")}</div>${notice}`;
  const { pair, currentOccurrenceContext } = options;
  const toolbar = pair ? renderPair(pair) : "";
  return `${toolbar}${notice}<ul class="module-hierarchy-tree">${roots.map(node => renderNode(node, currentModuleName, currentOccurrenceContext, pair)).join("")}</ul>`;
}

export function hasUnloadedInstances(nodes) {
  return nodes.some(({providerChildren: state, children}) =>
    state?.canLoad || state?.hasMore || state?.loading || hasUnloadedInstances(children));
}

// The local tree is immutable and already bounded. Keep its buttons mounted
// across input and sibling navigation so focus and scroll anchors survive.
export function mountLocalHierarchy(container, roots) {
  container.innerHTML = renderModuleHierarchyPanel(roots, null) +
    '<div class="module-hierarchy-empty" hidden>No matching module or instance</div>';
  const search = container.querySelector("[data-hierarchy-search]");
  const empty = container.querySelector(".module-hierarchy-empty");
  const buttons = container.querySelectorAll("[data-module-hierarchy-name]");
  const rows = [];
  const groups = new Map();
  function bind(node) {
    const button = buttons[rows.length];
    const row = {node, button, item:button.parentElement, labels:searchLabels(node)};
    const parent = row.item.parentElement;
    if (parent.classList.contains("hierarchy-leaves")) {
      if (!groups.has(parent)) groups.set(parent, {count:0, last:null});
      row.group = groups.get(parent);
    }
    rows.push(row);
    row.children = node.children.map(bind);
    return row;
  }
  const tree = roots.map(bind);
  let lastQuery, selection;
  function filter(row, query, parentMatches) {
    const matches = parentMatches || row.labels.some(label => label.includes(query));
    let visible = matches;
    for (const child of row.children) if (filter(child, query, matches)) visible = true;
    if (row.item.hidden === visible) row.item.hidden = !visible;
    if (row.group && visible) row.group.count++;
    return visible;
  }
  function listedOccurrences(moduleName) {
    if (!lastQuery) return null;
    const visible = new Set();
    for (const {node, item} of rows) {
      if (!item.hidden && node.moduleName === moduleName) {
        visible.add(JSON.stringify([node.rootModuleName, node.canonicalOccurrencePath]));
      }
    }
    return visible;
  }
  return { roots, listedOccurrences, update(query, moduleName, context) {
    const normalized = query.trim().toLocaleLowerCase();
    if (normalized !== lastQuery) {
      let any = false;
      for (const row of tree) if (filter(row, normalized, !normalized)) any = true;
      for (const [list, group] of groups) {
        if (group.last !== group.count) {
          list.parentElement.hidden = !group.count;
          list.style.setProperty("--visible-leaves", group.count);
          group.last = group.count;
        }
        group.count = 0;
      }
      empty.hidden = any;
      if (search) search.hidden = !normalized;
      lastQuery = normalized;
    }
    const key = JSON.stringify([moduleName, context?.rootModuleName, context?.occurrencePath]);
    if (selection === key) return;
    for (const {node, button} of rows) {
      const current = node.moduleName === moduleName && matchesOccurrence(node, context);
      if (current === button.hasAttribute("aria-current")) continue;
      button.classList.toggle("is-current", current);
      if (current) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
    selection = key;
  } };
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

// Keep leaf buttons in native Tab order. Only the nearby groups need text
// layout and paint. Mixed-depth lists and provider controls have variable heights.
const LEAVES_PER_GROUP = 32;
function renderChildren(nodes, render) {
  if (nodes.length < 2 * LEAVES_PER_GROUP || nodes.some(node =>
    node.providerChildren || node.children.length || node.truncated)) return nodes.map(render).join("");
  const groups = [];
  for (let i = 0; i < nodes.length; i += LEAVES_PER_GROUP) {
    const buttons = nodes.slice(i, i + LEAVES_PER_GROUP).map(render).join("");
    groups.push(`<li role="presentation"><ul role="presentation" class="hierarchy-leaves">${buttons}</ul></li>`);
  }
  return groups.join("");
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
    ? `<ul>${renderChildren(node.children, child => renderNode(child, currentModuleName, currentOccurrenceContext, pair))}</ul>`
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
  if (!context) return !node.canonicalOccurrencePath?.length;
  const path = context.occurrencePath || [];
  const nodePath = node.canonicalOccurrencePath || [];
  return (context.rootModuleName || null) === (node.rootModuleName || node.moduleName) &&
    path.length === nodePath.length && path.every((segment, index) => segment === nodePath[index]);
}

function searchLabels(node) {
  return [node.moduleName, node.moduleLabel, node.instanceName, node.instanceLabel]
    .map(value => String(value || "").toLocaleLowerCase());
}

function filterNode(node, query) {
  const matchesSelf = searchLabels(node).some(label => label.includes(query));
  if (matchesSelf) return node;
  const matchingChildren = node.children.map((child) => filterNode(child, query)).filter(Boolean);
  if (matchingChildren.length === 0) return null;
  return Object.freeze({
    ...node,
    children: Object.freeze(matchingChildren)
  });
}
