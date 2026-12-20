const isEndpoint = role => role === "stem" || role === "merge";

function endpointLayoutChanged(previous, next) {
  if (!previous || previous.labels !== next.labels || previous.labelsVisible !== next.labelsVisible) return true;
  // The two labels share a placement decision. Changing just the merge can
  // move the stem label too, even if the stem retained its role.
  for (const [id, role] of next.nodeRoles) {
    if (isEndpoint(role) && previous.nodeRoles.get(id) !== role) return true;
  }
  return false;
}

// Domain-generated primitives are serialized by the injected presentation port.
// Selection updates touch only the old/new result members. Dimming uses one root
// attribute; label installation is batched independently of the main graph.
export function createAigStructureCanvas({ mount, serialize, readBaseEdgeStyle, schedule = requestAnimationFrame }) {
  let elements = new Map(), positions = new Map(), previous = null, epoch = 0;
  let labels = null, pendingLabels = null, failedLabels = null;
  function label(element, primitive) {
    element.querySelector(":scope > .aig-block-label")?.remove();
    if (primitive) element.insertAdjacentHTML("beforeend", serialize(primitive));
  }
  function updateLabels(next, onLabelFailure) {
    if (labels === next || pendingLabels === next) return;
    const ticket = ++epoch;
    // Until the last successful batch, retain every ID that might need
    // cleanup on replacement. A failed map remains eligible for retry.
    labels = new Set([...(labels?.keys() || []), ...next.keys()]);
    pendingLabels = next;
    const ids = [...labels];
    let offset = 0;
    const batch = () => {
      if (ticket !== epoch) return;
      try {
        const end = Math.min(offset + 100, ids.length);
        for (; offset < end; offset++) {
          const id = ids[offset], element = elements.get(id);
          if (element) label(element, next.get(id));
          if (ticket !== epoch) return;
        }
        if (offset < ids.length) schedule(batch);
        else {
          labels = next;
          pendingLabels = null;
          failedLabels = null;
        }
      } catch (error) {
        if (ticket !== epoch) return;
        pendingLabels = null;
        if (failedLabels === next) return;
        failedLabels = next;
        onLabelFailure(error, ids[offset]);
      }
    };
    batch();
  }
  function update(next, onLabelFailure) {
    const svg = mount.querySelector("svg");
    if (!svg) return;
    for (const [key, value] of [["data-aig-analysis-active", next.active], ["data-aig-analysis-dim", next.dim],
      ["data-aig-block-labels", next.labelsVisible]]) {
      if (svg.getAttribute?.(key) !== String(value)) svg.setAttribute(key, String(value));
    }
    // Only completed presentations carry role maps. A failed update leaves
    // sets of possibly touched IDs, all of which need reconciliation.
    const prior = previous?.nodeRoles.get ? previous : null;
    const moveEndpoints = endpointLayoutChanged(prior, next);
    const nodes = new Set([...(previous?.nodeRoles.keys() || []), ...next.nodeRoles.keys()]);
    const edges = new Set([...(previous?.edgeRoles.keys() || []), ...next.edgeRoles.keys()]);
    // Keep the touched IDs if a host fails halfway through an overlay. A
    // subsequent clear must remove partial marks as well as the old selection.
    previous = { nodeRoles: nodes, edgeRoles: edges };
    for (const id of nodes) {
      const role = next.nodeRoles.get(id);
      if (role && prior?.nodeRoles.get(id) === role && !(moveEndpoints && isEndpoint(role))) continue;
      const element = elements.get(id), position = positions.get(id);
      if (!element || !position) continue;
      element.querySelector(":scope > .aig-structure-selection")?.remove();
      if (role) {
        element.setAttribute("data-aig-analysis-role", role);
        element.insertAdjacentHTML("beforeend", `<g class="aig-structure-selection" pointer-events="none">${next.nodeOverlay(position).map(serialize).join("")}</g>`);
      } else element.removeAttribute("data-aig-analysis-role");
    }
    for (const id of edges) {
      const role = next.edgeRoles.get(id);
      if (role && prior?.edgeRoles.get(id) === role) continue;
      const element = elements.get(id);
      if (!element) continue;
      const style = { ...readBaseEdgeStyle(id), ...next.edgeStyle(id) };
      if (role) element.setAttribute("data-aig-analysis-role", role); else element.removeAttribute("data-aig-analysis-role");
      for (const shape of element.querySelectorAll(".aig-edge-path")) for (const [name, value] of Object.entries(style)) {
        if (value == null) shape.removeAttribute(name); else shape.setAttribute(name, value);
      }
      for (const arrow of element.querySelectorAll(".aig-edge-arrow")) { arrow.setAttribute("fill", style.stroke); arrow.setAttribute("stroke", style.stroke); }
    }
    updateLabels(next.labels, onLabelFailure);
    previous = next;
  }
  function bind(nextElements, nextPositions) {
    epoch++;
    elements = nextElements;
    positions = nextPositions;
    previous = null;
    labels = pendingLabels = failedLabels = null;
  }
  return Object.freeze({ update, bind, dispose() { bind(new Map(), new Map()); } });
}
