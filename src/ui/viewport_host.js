import { setVectorGesturePreview } from "./schematic_viewport.js";
import { createSvgViewportHost } from "./svg_viewport_host.js";

const registeredHosts = new WeakMap();
const svgHosts = new WeakMap();

// The render owner registers its committed host against the stable viewport.
// Releasing an older render cannot remove a newer registration.
export function registerViewportHost(mount, host) {
  registeredHosts.set(mount, host);
  return () => {
    if (registeredHosts.get(mount) === host) registeredHosts.delete(mount);
  };
}

export function getViewportHost(mount) {
  if (!mount) return null;
  const committed = registeredHosts.get(mount);
  if (committed) return committed;
  let svgHost = svgHosts.get(mount);
  if (!svgHost) {
    svgHost = createSvgViewportHost(mount);
    svgHosts.set(mount, svgHost);
  }
  return svgHost;
}

export function setViewportGesturePreview(canvas, kind, active) {
  const mounts = viewportMounts(canvas);
  if (mounts.length) {
    for (const mount of mounts) getViewportHost(mount)?.setGesturePreview(kind, active);
  } else {
    setVectorGesturePreview(canvas, kind === "pan" ? "is-vector-panning" : "is-vector-zooming", active);
  }
}

export function hasCompositedViewport(canvas) {
  const mounts = viewportMounts(canvas);
  if (!mounts.length) return Boolean(canvas.querySelector?.("svg[data-composited-viewport]"));
  return mounts.some(mount => !mount.closest?.("[hidden]") && getViewportHost(mount)?.isCompositedViewport?.());
}

export function hasCanvasViewport(canvas) {
  return viewportMounts(canvas).some(mount => registeredHosts.get(mount)?.backend === "canvas" && !mount.closest?.("[hidden]"));
}

export function hasOnlyCanvasViewports(canvas) {
  const visible = viewportMounts(canvas).filter(mount => !mount.closest?.("[hidden]"));
  return visible.length > 0 && visible.every(mount => registeredHosts.get(mount)?.backend === "canvas");
}

// Pan and wheel use the workbench's outer Single/Compare shells. A descendant
// selector on the canvas would also walk every element in the schematic.
function viewportMounts(canvas) {
  const mounts = [];
  for (const child of canvas.children || []) {
    if (child.classList.contains("schematic-mount")) mounts.push(child);
    if (!child.classList.contains("compare-mount")) continue;
    for (const pane of child.children) {
      for (const mount of pane.children) {
        if (mount.classList.contains("schematic-mount")) mounts.push(mount);
      }
    }
  }
  return mounts;
}
