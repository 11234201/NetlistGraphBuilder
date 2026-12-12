// A menu command becomes hidden while its modal is open. Capture its disclosure
// before changing domains, with File as a fallback if the side disappears.
export function captureDialogFocus(document) {
  const opener = document?.activeElement;
  const summary = opener?.closest?.("details.toolbar-menu")?.querySelector("summary");
  return () => {
    if (!document || document.querySelector?.("dialog[open]")) return;
    for (const element of [summary, opener, document.querySelector?.("#fileMenu > summary")]) {
      if (element && element !== document.body && !element.disabled && !element.hidden) {
        element.focus({ preventScroll: true });
        if (document.activeElement === element) return;
      }
    }
  };
}
