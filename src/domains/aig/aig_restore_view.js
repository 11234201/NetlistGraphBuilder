import { adaptAndNotBlif } from "./aig_semantics.js";
import { normalizeAig } from "./aig_normalize.js";
import { aigError } from "./aig_diagnostics.js";

const nodeKey = (node) => JSON.stringify([node.kind,
  node.sourceRefs.map((ref) => [ref.id, Boolean(ref.alias), ref.generatedFor || null, Boolean(ref.inverted)])]);
const edgeKey = (edge, source = edge.source, target = edge.target) => JSON.stringify([source, target, edge.inverted,
  edge.sourceRefs.map((ref) => [ref.id, ref.targetId, ref.slot, Boolean(ref.sourceInverted), ref.generatedFor || null])]);

// Read the old representative only for a saved v1 view. IDs are matched by the
// unchanged source references, including original input slots, never by labels.
export function restoreAigView(document, value) {
  const imported = document.model;
  const model = imported.model;
  if (!value || value.normalizationVersion !== 1 || imported.format !== "blif" || model.normalizationVersion === 1) return value;
  const focus = value.focus;
  const path = focus?.showPath;
  const hasReferences = value.selectedId || focus?.focusedRootNodeIds?.length || focus?.activeFocusedRootNodeId ||
    path?.starts?.length || path?.ends?.length;
  if (!hasReferences) return { ...value, normalizationVersion: model.normalizationVersion };
  const legacy = normalizeAig(adaptAndNotBlif(imported.source, { name: imported.name }), { name: imported.name, normalizationVersion: 1 });
  const bySource = new Map(model.nodes.map((node) => [nodeKey(node), node.id]));
  const nodes = new Map(legacy.nodes.map((node) => [node.id, bySource.get(nodeKey(node))]));
  const edgesBySource = new Map(model.edges.map((edge) => [edgeKey(edge), edge.id]));
  const edges = new Map(legacy.edges.map((edge) => [edge.id, edgesBySource.get(edgeKey(edge, nodes.get(edge.source), nodes.get(edge.target)))]));
  if (bySource.size !== model.nodes.length || edgesBySource.size !== model.edges.length ||
      [...nodes.values(), ...edges.values()].some((id) => !id)) {
    throw aigError("Saved AIG identities could not be matched to their source objects", { name: imported.name }, {}, "aig.restore-identity");
  }
  const objectId = (id) => nodes.get(id) || edges.get(id) || null;
  function endpoint(key) {
    if (nodes.has(key)) return nodes.get(key);
    let parts;
    try { parts = JSON.parse(key); } catch { /* A stale endpoint is diagnosed by the path boundary. */ }
    if (Array.isArray(parts) && parts.length === 5 && nodes.has(parts[0])) return JSON.stringify([nodes.get(parts[0]), ...parts.slice(1)]);
    return key;
  }
  const changed = [...nodes].some(([oldId, newId]) => oldId !== newId);
  return { ...value, normalizationVersion: model.normalizationVersion,
    selectedId: objectId(value.selectedId),
    ...(focus ? { focus: { ...focus,
      focusedRootNodeIds: (focus.focusedRootNodeIds || []).map((id) => nodes.get(id)).filter(Boolean),
      activeFocusedRootNodeId: nodes.get(focus.activeFocusedRootNodeId) || null,
      ...(path ? { showPath: { ...path, starts: (path.starts || []).map(endpoint), ends: (path.ends || []).map(endpoint) } } : {})
    } } : {}),
    // Structure selections name recomputed analysis products, not source nodes.
    ...(changed && value.panels?.analysis?.selectedId ? { panels: { ...value.panels,
      analysis: { ...value.panels.analysis, selectedId: null } } } : {})
  };
}
