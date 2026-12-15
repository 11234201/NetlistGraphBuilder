import { panelPage } from "./analysis_display.js";

// Keep only the presentation of a mounted region. In particular, never
// retain a detail's graph after its inspector switches to a different target.
const rendered = new WeakMap();

function restoreFocus(region, active) {
  if (active.dataset.reconAction === "toggle-union") {
    region.querySelector('[data-recon-action="toggle-union"]')?.focus({ preventScroll: true });
  } else if (active.dataset.reconResult) {
    const rows = region.querySelectorAll("[data-recon-result]");
    [...rows].find(row => row.dataset.reconResult === active.dataset.reconResult)?.focus({ preventScroll: true });
  }
}

function updateRegion(region, content) {
  const previous = rendered.get(region);
  const page = content.inputs ? panelPage(previous, content.inputs, content.render) : { markup: content };
  if (previous?.markup !== page.markup) {
    const active = region.ownerDocument.activeElement;
    const focused = active && region.contains(active);
    region.innerHTML = page.markup.html ?? page.markup;
    if (focused) restoreFocus(region, active);
  }
  rendered.set(region, page);
}

export function renderReconvergenceRegions(host, sections) {
  const entries = Object.entries(sections);
  const children = host.childNodes;
  if (children.length === entries.length && entries.every(([name], i) => children[i].dataset?.reconRegion === name)) {
    entries.forEach(([, content], i) => updateRegion(children[i], content));
    for (const child of children) rendered.get(child)?.markup.attach?.();
    return;
  }
  // Change between object, result and empty modes in one DOM commit. Empty
  // inspectors must stay :empty so the normal selection hint is visible.
  host.replaceChildren(...entries.map(([name, content]) => {
    const region = host.ownerDocument.createElement("div");
    region.dataset.reconRegion = name;
    updateRegion(region, content);
    return region;
  }));
  for (const child of host.childNodes) rendered.get(child)?.markup.attach?.();
}
