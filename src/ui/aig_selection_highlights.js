import { createLatestFrameScheduler } from "./frameScheduler.js";

const halos = new WeakMap();
function paint(element, role, colors) {
  if (!element) return;
  if (role) element.setAttribute("data-neighbor-role", role);
  else element.removeAttribute("data-neighbor-role");
  if (!halos.has(element)) halos.set(element, element.querySelectorAll(".aig-neighbor-halo"));
  for (const halo of halos.get(element)) {
    const visibility = role ? "visible" : "hidden";
    if (halo.getAttribute?.("visibility") !== visibility) halo.setAttribute("visibility", visibility);
    if (role && halo.getAttribute?.("stroke") !== colors[role]) halo.setAttribute("stroke", colors[role]);
  }
}

function* differences(previous, next) {
  for (const id of previous.keys()) if (!next.has(id)) yield id;
  for (const [id, role] of next) if (previous.get(id) !== role) yield id;
}

export function updateAigSelectionHighlights(elements, previous, next, colors) {
  for (const id of differences(previous, next)) paint(elements.get(id), next.get(id), colors);
}

// The applied map follows completed DOM writes, including part of a frame
// sequence. A superseding selection therefore clears even a half-painted cone.
const frameSize = 192;
export function createAigHighlightPainter(onFailure, frames) {
  let applied = new Map();
  const scheduler = createLatestFrameScheduler(draw, frames);
  function draw(job) {
    try {
      for (let i = 0; i < frameSize; i++) {
        const { done, value:id } = job.changes.next();
        if (done) { job.dim(); return; }
        const role = job.next.get(id);
        paint(job.elements.get(id), role, job.colors);
        if (role) applied.set(id, role);
        else applied.delete(id);
      }
      scheduler.schedule(job);
    } catch (error) { onFailure(error); }
  }
  return {
    update(elements, next, colors, dim) {
      scheduler.cancel();
      if (applied.size + next.size <= frameSize) {
        updateAigSelectionHighlights(elements, applied, next, colors);
        applied = new Map(next);
        dim();
      } else {
        scheduler.schedule({ elements, next, colors, dim, changes:differences(applied, next) });
      }
    },
    reset(restoredElements) {
      scheduler.cancel();
      applied.clear();
      // Only a rolled-back SVG can contain roles from an interrupted frame.
      if (restoredElements) for (const [id, element] of restoredElements) {
        const role = element.getAttribute("data-neighbor-role");
        if (role) applied.set(id, role);
      }
    }
  };
}
