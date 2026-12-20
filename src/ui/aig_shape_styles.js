// Level imports can finish after the user has changed more than one overlay.
// Compare against the policy used to draw this SVG, using only visible IDs.
export function applyAigShapeStyles(workspace, elements, before, next) {
  const { feature, displayQuery: query, displayModel, displayAnalysis } = workspace;
  const criticalChanged = before.critical !== next.critical;
  function paintNode(id) {
    const element = elements.get(id);
    if (!element) return;
    const style = feature.nodeStyle(workspace, query.nodeById.get(id), next);
    for (const shape of element.querySelectorAll(".aig-node-shape")) setAttributes(shape, style);
  }
  if (criticalChanged) {
    for (const id of query.criticalNodes) paintNode(id);
    for (const id of query.criticalEdges) {
      const element = elements.get(id);
      if (!element) continue;
      const style = feature.edgeStyle(workspace, query.edgeById.get(id), next);
      // A selected structure owns the edge stroke, width and arrow. Keep the
      // critical marker current until clearing it restores the new base style.
      const overlay = element.hasAttribute("data-aig-analysis-role");
      const attributes = overlay ? { "data-aig-critical": style["data-aig-critical"] } : style;
      for (const shape of element.querySelectorAll(".aig-edge-path")) setAttributes(shape, attributes);
      if (!overlay) for (const arrow of element.querySelectorAll(".aig-edge-arrow")) {
        setAttributes(arrow, { fill: style.stroke, stroke: style.stroke });
      }
    }
  }
  for (const id of feature.changedFanoutNodes(displayModel, displayAnalysis, before, next)) {
    if (!criticalChanged || !query.criticalNodes.has(id)) paintNode(id);
  }
}

function setAttributes(element, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = element.getAttribute(key);
    if (value == null) {
      if (previous !== null) element.removeAttribute(key);
    } else if (previous !== String(value)) element.setAttribute(key, String(value));
  }
}
