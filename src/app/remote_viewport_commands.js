import { getViewportHost } from "../ui/viewport_host.js";
import { getAdaptiveMaxScale, getPannedTransform } from "../ui/viewport.js";
import { getBoundedZoomFactor, zoomViewportAtPoint } from "../foundation/viewport_zoom.js";
import { invalid, number } from "./remote_object_queries.js";

export function runViewportCommand(job, viewport, mount, commit, fit) {
  const host = getViewportHost(mount);
  const rect = host?.getViewportRect(), box = host?.getContentBounds();
  if (job.name === "viewport fit") { fit(); return; }
  if (job.name === "viewport get") return { ...viewport, width:rect?.width || 0,height:rect?.height || 0,
    viewBox:box ? {x:box.x,y:box.y,width:box.width,height:box.height} : null };
  if (!box || !rect?.width || !rect.height) throw invalid("VIEW_UNAVAILABLE","A mounted canvas is required");
  let next, normalizedAnchor;
  if (job.name === "viewport pan") {
    next = getPannedTransform(viewport,{x:0,y:0},{x:number(job.args[0],"dx"),y:number(job.args[1],"dy")},box,rect);
  } else {
    const factor = number(job.args[0],"zoom factor");
    if (factor <= 0) throw invalid("INVALID_ARGUMENT","Zoom factor must be positive");
    const [x,y] = job.opts.at || [rect.width / 2, rect.height / 2];
    normalizedAnchor = { x: number(x,"anchor x") / rect.width, y: number(y,"anchor y") / rect.height };
    const point = host.screenToViewport((rect.left ?? 0) + number(x,"anchor x"), (rect.top ?? 0) + number(y,"anchor y"));
    const ratio = getBoundedZoomFactor(viewport.scale, factor, 0.25, getAdaptiveMaxScale(box.width,rect.width,box.height,rect.height));
    next = zoomViewportAtPoint(viewport, point, ratio);
  }
  commit(next, { normalizedAnchor });
  return next;
}
