// Up and Down follow the bottom-to-top drawing. When on an edge remember
// which endpoint the user came from, so Left/Right visit that same slot list.
export function nextAigFocus({ displayAnalysis: { incoming, outgoing }, displayQuery }, id, key, origin) {
  const edge = displayQuery.edgeById.get(id);
  if (key === "ArrowUp" || key === "ArrowDown") {
    const up = key === "ArrowUp";
    if (edge) return { id: up ? edge.target : edge.source };
    return { id: (up ? outgoing : incoming)[id]?.[0], origin: id };
  }
  if (!edge) {
    const list = incoming[id]?.length ? incoming[id] : outgoing[id];
    return { id: key === "ArrowLeft" ? list?.at(-1) : list?.[0], origin: id };
  }
  const fromSource = edge.source === origin;
  const list = fromSource ? outgoing[edge.source] : incoming[edge.target];
  const position = list.indexOf(id);
  const step = key === "ArrowRight" ? 1 : -1;
  return { id: list[(position + step + list.length) % list.length], origin };
}

export function bindAigCanvasFocus(mount, readWorkspace, center, onFailure) {
  let elements = new Map(), current, origin;
  function move(id) {
    const next = elements.get(id);
    if (!next || next === current) return;
    current?.setAttribute("tabindex", "-1");
    next.setAttribute("tabindex", "0");
    current = next;
    origin = undefined;
  }
  mount.addEventListener("focusin", event => move(event.target.closest("[data-domain-object]")?.dataset.domainObject));
  mount.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key) ||
        event.altKey || event.metaKey || event.ctrlKey || event.isComposing || event.defaultPrevented) return;
    const id = event.target.closest("[data-domain-object]")?.dataset.domainObject;
    if (!elements.has(id)) return;
    event.preventDefault();
    try {
      const next = nextAigFocus(readWorkspace(), id, event.key, origin);
      const element = elements.get(next.id);
      if (!element) return;
      element.focus({ preventScroll: true });
      origin = next.origin;
      center(next.id);
    } catch (error) { onFailure(error, id); }
  });
  return {
    attach(objects) {
      elements = objects;
      // An image role can hide the interactive children from assistive technology.
      const svg = mount.querySelector("svg");
      svg?.setAttribute("role", "group");
      svg?.setAttribute("aria-description", "Use Up and Down to follow connections, Left and Right to change slots, and Tab to leave. Teal marks keyboard focus. Enter or Space selects it in purple. F locates the selection.");
      current = mount.querySelector('[data-domain-object][tabindex="0"]');
      origin = undefined;
    },
    select(id) {
      if (!current?.matches(":focus")) move(id);
    },
    clear() { elements = new Map(); current = origin = undefined; }
  };
}
