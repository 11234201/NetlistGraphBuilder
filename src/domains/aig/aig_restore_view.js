import { isAigNormalizationVersion } from "../../contracts/aig_identity.js";
import { adaptAndNotBlif } from "./aig_semantics.js";
import { normalizeAig } from "./aig_normalize.js";
import { aigError } from "./aig_diagnostics.js";

const nodeKey = (node) => JSON.stringify([node.kind,
  node.sourceRefs.map((ref) => [ref.id, Boolean(ref.alias), ref.generatedFor || null, Boolean(ref.inverted)])]);
const edgeKey = (edge, source = edge.source, target = edge.target) => JSON.stringify([source, target, edge.inverted,
  edge.sourceRefs.map((ref) => [ref.id, ref.targetId, ref.slot, Boolean(ref.sourceInverted), ref.generatedFor || null])]);

// Rebuild only the numbering used by a referenced older BLIF view. Source
// references and original input slots survive changes in IDs and display names.
export function restoreAigView(document, value) {
  const imported = document.model;
  const model = imported.model;
  const version = value?.normalizationVersion;
  if (version === undefined) return value;
  if (!isAigNormalizationVersion(version)) {
    throw aigError("Unsupported saved AIG identity version", imported, {}, "aig.restore-identity");
  }
  if (imported.format !== "blif" || version === model.normalizationVersion) return value;
  if (version > model.normalizationVersion) {
    throw aigError("Saved AIG identities require a newer model", imported, {}, "aig.restore-identity");
  }
  const focus = value.focus;
  const path = focus?.showPath;
  const panels = value.panels;
  const hasReferences = value.selectedId || value.mapping?.nodeId || panels?.inspector?.mapping?.nodeId ||
    panels?.analysis?.selectedId || focus?.focusedRootNodeIds?.length || focus?.activeFocusedRootNodeId ||
    path?.starts?.length || path?.ends?.length || path?.through?.length;
  if (!hasReferences) return { ...value, normalizationVersion: model.normalizationVersion };
  const legacy = normalizeAig(adaptAndNotBlif(imported.source, { name: imported.name }), { name: imported.name, normalizationVersion: version });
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
  function remapBinding(owner) {
    if (!owner?.mapping?.nodeId) return {};
    const nodeId = nodes.get(owner.mapping.nodeId);
    return { mapping: nodeId ? { ...owner.mapping, nodeId } : null };
  }
  const clearAnalysis = panels?.analysis?.selectedId && [...nodes].some(([oldId, newId]) => oldId !== newId);
  const inspector = panels?.inspector;
  return { ...value, normalizationVersion: model.normalizationVersion,
    selectedId: objectId(value.selectedId),
    ...remapBinding(value),
    ...(focus ? { focus: { ...focus,
      focusedRootNodeIds: (focus.focusedRootNodeIds || []).map((id) => nodes.get(id)).filter(Boolean),
      activeFocusedRootNodeId: nodes.get(focus.activeFocusedRootNodeId) || null,
      ...(path ? { showPath: { ...path, starts: (path.starts || []).map(endpoint), ends: (path.ends || []).map(endpoint),
        ...(Array.isArray(path.through) ? { through: path.through.map(endpoint) } : {}) } } : {})
    } } : {}),
    // Structure selections name recomputed analysis products, not source nodes.
    ...(inspector?.mapping?.nodeId || clearAnalysis ? { panels: { ...panels,
      ...(inspector?.mapping?.nodeId ? { inspector: { ...inspector, ...remapBinding(inspector) } } : {}),
      ...(clearAnalysis ? { analysis: { ...panels.analysis, selectedId: null } } : {})
    } } : {})
  };
}
