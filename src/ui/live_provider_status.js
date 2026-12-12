// Presentation only. Application callbacks own refresh/timing work and errors.
export function createLiveProviderStatus({ statusBar, onRefresh, onTiming } = {}) {
  if (!statusBar?.ownerDocument || !statusBar.parentElement) throw new TypeError("Live Provider status requires a mounted status bar");
  const document = statusBar.ownerDocument;
  const section = document.createElement("section"), caption = document.createElement("span"), timing = document.createElement("span");
  const errorText = document.createElement("span"), refresh = document.createElement("button"), refreshTiming = document.createElement("button");
  section.className = "live-provider-status"; section.hidden = true;
  Object.assign(section.style, { display: "none", alignItems: "center", flexWrap: "wrap", gap: "8px", maxWidth: "100%" });
  section.setAttribute("role", "status"); section.setAttribute("aria-live", "polite"); section.setAttribute("aria-label", "Live Provider");
  caption.className = "live-provider-revision"; timing.className = "live-provider-timing"; errorText.className = "live-provider-error";
  refresh.type = refreshTiming.type = "button";
  refresh.textContent = "Refresh design"; refreshTiming.textContent = "Refresh timing";
  refresh.className = refreshTiming.className = "mini-button";
  refresh.hidden = typeof onRefresh !== "function"; refreshTiming.hidden = typeof onTiming !== "function";
  section.append(caption, timing, errorText, refresh, refreshTiming);
  statusBar.insertAdjacentElement("afterend", section);
  let disposed = false;
  const refreshDesign = () => { if (!disposed && !refresh.disabled) return onRefresh?.(); };
  const updateTiming = () => { if (!disposed && !refreshTiming.disabled) return onTiming?.(); };
  refresh.addEventListener("click", refreshDesign); refreshTiming.addEventListener("click", updateTiming);
  return Object.freeze({ element: section,
    render({ designId, displayedRevision, availableRevision, timingText = "", loading = false, error = "", hasTiming = true, canRefreshTiming = true, busy } = {}) {
      if (disposed) return;
      const design = displayText(designId, 256), displayed = revisionText(displayedRevision), available = revisionText(availableRevision);
      const lines = [design ? `Live ${design}` : "Live design"];
      if (displayed) lines.push(`displayed rev ${displayed}`);
      if (available && availableRevision !== displayedRevision) lines.push(`revision ${available} available`);
      if (busy) lines.push(`EDA busy${busy.operation ? " (" + displayText(busy.operation, 128) + ")" : ""} · Try again after the pass`);
      if (loading) lines.push("Loading…");
      caption.textContent = lines.join(" · ");
      timing.textContent = displayText(timingText); timing.hidden = !timing.textContent;
      errorText.textContent = displayText(error); errorText.hidden = !errorText.textContent;
      section.hidden = !design && !displayed && !available && !loading && !timing.textContent && !errorText.textContent;
      section.style.display = section.hidden ? "none" : "inline-flex";
      section.setAttribute("aria-busy", String(Boolean(loading)));
      refresh.disabled = Boolean(loading);
      refreshTiming.hidden = !hasTiming || typeof onTiming !== "function";
      refreshTiming.disabled = Boolean(loading) || !canRefreshTiming;
    },
    dispose() {
      if (disposed) return;
      disposed = true; refresh.removeEventListener("click", refreshDesign); refreshTiming.removeEventListener("click", updateTiming); section.remove();
    }
  });
}

function displayText(value, limit = 2048) { return typeof value === "string" ? value.slice(0, limit) : ""; }
function revisionText(value) { return Number.isSafeInteger(value) && value > 0 ? String(value) : ""; }
