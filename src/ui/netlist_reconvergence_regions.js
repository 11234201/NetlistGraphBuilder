import { analysisPagerTarget } from "./analysis_display.js";

// Keep only the presentation of a mounted region. In particular, never
// retain a detail's graph after its inspector switches to a different target.
const rendered = new WeakMap();
const markup = content => typeof content === "string" ? content : content.render();

function restoreFocus(region, active) {
  const pager = active.closest("[data-recon-page]");
  if (pager) {
    const ordinal = [...pager.querySelectorAll("button")].indexOf(active);
    const buttons = region.querySelectorAll("[data-recon-page] button");
    analysisPagerTarget([...buttons], ordinal)?.focus({ preventScroll: true });
  } else if (active.dataset.reconAction === "toggle-union") {
    region.querySelector('[data-recon-action="toggle-union"]')?.focus({ preventScroll: true });
  } else if (active.dataset.reconResult) {
    const rows = region.querySelectorAll("[data-recon-result]");
    [...rows].find(row => row.dataset.reconResult === active.dataset.reconResult)?.focus({ preventScroll: true });
  }
}

function updateRegion(region, content) {
  const previous = rendered.get(region);
  const inputs = content.inputs;
  if (inputs && previous?.inputs?.length === inputs.length &&
      inputs.every((value, i) => previous.inputs[i] === value)) return;
  const html = markup(content);
  if (previous?.html !== html) {
    const active = region.ownerDocument.activeElement;
    const focused = active && region.contains(active);
    region.innerHTML = html;
    if (focused) restoreFocus(region, active);
  }
  rendered.set(region, { inputs, html });
}

export function renderReconvergenceRegions(host, sections) {
  const document = host.ownerDocument;
  if (!document?.createElement || !host.replaceChildren || !host.childNodes) {
    const html = Object.values(sections).map(markup).join("");
    if (host.innerHTML !== html) host.innerHTML = html;
    return;
  }
  const entries = Object.entries(sections);
  const children = host.childNodes;
  if (children.length === entries.length && entries.every(([name], i) => children[i].dataset?.reconRegion === name)) {
    entries.forEach(([, content], i) => updateRegion(children[i], content));
    return;
  }
  // Change between object, result and empty modes in one DOM commit. Empty
  // inspectors must stay :empty so the normal selection hint is visible.
  host.replaceChildren(...entries.map(([name, content]) => {
    const region = document.createElement("div");
    region.dataset.reconRegion = name;
    updateRegion(region, content);
    return region;
  }));
}
