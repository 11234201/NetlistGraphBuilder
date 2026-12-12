import { isEditableInputTarget } from "./quick_input_controller.js";

export function isCanvasShortcutBlocked(event) {
  return event.defaultPrevented || event.isComposing || isEditableInputTarget(event.target)
    || event.target?.closest?.("dialog[open]") || event.target?.ownerDocument?.querySelector?.("dialog[open]");
}

export function handleFocusShortcut(event, focus, enabled = true) {
  if (!enabled || event.key?.toLowerCase() !== "f" || event.altKey || event.ctrlKey || event.metaKey
    || isCanvasShortcutBlocked(event)) return;
  event.preventDefault();
  focus();
}
