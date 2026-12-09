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
  const mounts = canvas.querySelectorAll?.(".schematic-mount");
  if (mounts?.length) {
    for (const mount of mounts) getViewportHost(mount)?.setGesturePreview(kind, active);
  } else {
    setVectorGesturePreview(canvas, kind === "pan" ? "is-vector-panning" : "is-vector-zooming", active);
  }
}

export function hasCompositedViewport(canvas) {
  const mounts = canvas.querySelectorAll?.(".schematic-mount");
  if (!mounts?.length) return Boolean(canvas.querySelector?.("svg[data-composited-viewport]"));
  return [...mounts].some(mount => getViewportHost(mount)?.isCompositedViewport?.());
}

export function hasCanvasViewport(canvas) {
  const mounts = canvas.querySelectorAll?.(".schematic-mount") || [];
  return [...mounts].some(mount => registeredHosts.get(mount)?.backend === "canvas" && !mount.closest?.("[hidden]"));
}
