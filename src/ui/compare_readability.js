import { createViewportProjection } from "../foundation/viewport.js";

// Each split has one 6px gutter, one 1px divider and two 28px headers.
// Compare the limiting pane at Fit, independently of manual zoom or pan.
const divider = 7;
const header = 28;
export function compareSplitAdvice(frames, layout) {
  const { left, right } = frames;
  if (!left?.viewBox || !right?.viewBox) return null;
  const a = left.viewportSize, b = right.viewportSize;
  const stacked = layout === "vertical";
  const size = stacked
    ? { width: (a.width - divider) / 2, height: a.height + b.height + divider + header }
    : { width: a.width + b.width + divider, height: (a.height - divider - header) / 2 };
  if (size.width <= 0 || size.height <= 0) return null;
  const fit = bounds => Math.min(...[left, right].map(frame =>
    createViewportProjection(bounds || frame.viewportSize, frame.viewBox).fitScale));
  const gain = Math.round(100 * (fit(size) / fit() - 1));
  return gain > 0 ? { split: stacked ? "Left / Right" : "Top / Bottom", gain } : null;
}

export function createCompareReadability() {
  let previous;
  return (mount, frames) => {
    const hint = mount?.ownerDocument?.getElementById("compareFitHint");
    if (!hint) return;
    const layout = mount.closest(".compare-mount")?.classList.contains("is-vertical") ? "vertical" : "horizontal";
    if (previous?.layout === layout && previous.left === frames.left && previous.right === frames.right) return;
    previous = { layout, ...frames };
    const advice = compareSplitAdvice(frames, layout);
    hint.hidden = !advice;
    hint.textContent = advice ? `${advice.split} + Fit · +${advice.gain}%` : "";
    hint.title = advice ? `For larger labels choose ${advice.split}, then Fit view. The smaller side gains about ${advice.gain}% at Fit.` : "";
  };
}
