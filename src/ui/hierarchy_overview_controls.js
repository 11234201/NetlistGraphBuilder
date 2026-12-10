export function bindHierarchyOverviewControls({ canvas, overviewViewButton, overviewTargetSelect }, open, update, report) {
  const activate = (side) => Promise.resolve().then(() => open(side)).catch(error => {
    if (error?.name !== "AbortError") report(error.message);
  });
  overviewViewButton?.addEventListener("click", () => { void activate(overviewTargetSelect?.value); });
  overviewTargetSelect?.addEventListener("change", update);
  canvas?.addEventListener("click", (event) => {
    const button = event.target.closest("[data-open-hierarchy-overview]");
    if (!button) return;
    const side = button.closest("[data-compare-side]")?.dataset.compareSide;
    void activate(side);
  });
}

export function renderHierarchyOverviewControls(button, target, { compare, count, active }) {
  if (!button || !target) return;
  target.hidden = !compare;
  const sides = compare ? ["left", "right"].includes(target.value) ? [target.value] : ["left", "right"] : [null];
  button.disabled = sides.some(side => !count(side));
  const selected = sides.every(active);
  button.classList.toggle("is-active", selected);
  button.setAttribute?.("aria-pressed", String(selected));
  button.title = button.disabled ? "The selected view has no defined submodules" : "Show direct submodules and their connections";
}
