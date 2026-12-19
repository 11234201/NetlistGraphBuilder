// The status bar has a separate transient slot so finishing an activity never
// restores a stale message over a more recent selection or error.
export function createActivityIndicatorController({
  activity, document, windowTarget = document.defaultView, now = () => performance.now()
}) {
  const root = document.getElementById("workspaceActivities");
  const status = document.getElementById("activityStatus");
  const primary = root.querySelector(".workspace-activity-pill");
  const secondary = primary.cloneNode(true);
  root.append(secondary);
  const rows = [createRow(primary, "foreground"), createRow(secondary, "export")];
  let channels = {};
  let displayed = {};
  let pending = new Set();
  let timer = null;
  let suspended = false, disposed = false;

  function cancel(task) {
    if (!task?.cancellable || !activity.cancel(task.activityId)) return false;
    if (!channels[task.channel]) {
      const mode = document.getElementById("workspaceMode")?.textContent;
      const retained = task.channel === "foreground" && mode ? ` · Kept ${mode} view` : "";
      document.getElementById("statusBar").textContent = `Cancelled ${task.title}${retained}`;
    }
    return true;
  }

  function onKeydown(event) {
    // Let search, disclosures, drawers and native dialogs consume Escape first.
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat ||
        event.ctrlKey || event.metaKey || event.altKey ||
        document.querySelector("dialog[open], .toolbar-menu[open], #searchResults:not([hidden])")) return;
    if (cancel(channels.foreground) || cancel(channels.export)) event.preventDefault();
  }

  function createRow(element, channel) {
    const caption = element.querySelector(".activity-caption");
    const progress = element.querySelector("progress");
    const elapsed = element.querySelector(".activity-elapsed");
    const button = element.querySelector("button");
    const click = () => {
      const task = channels[channel];
      if (task?.visible) cancel(task);
    };
    button.addEventListener("click", click);
    return {
      channel,
      show(task) {
        element.hidden = !task?.visible;
        if (element.hidden) {
          if (caption.textContent) caption.textContent = caption.title = "";
          return;
        }
        const text = describe(task);
        if (caption.textContent !== text) caption.textContent = caption.title = text;
        const background = task.channel === "background";
        element.classList.toggle("is-background", background);
        button.hidden = background || !task.cancellable;
        button.setAttribute("aria-label", `Cancel ${task.title}`);
        if (task.indeterminate) progress.removeAttribute("value");
        else {
          progress.max = task.total;
          progress.value = task.completed;
        }
      },
      tick(task) {
        if (!task?.visible) return;
        const seconds = Math.floor((now() - task.startedAt) / 1000);
        elapsed.hidden = seconds < 2;
        if (!elapsed.hidden && elapsed.textContent !== seconds + "s") elapsed.textContent = seconds + "s";
      },
      dispose() {
        element.hidden = true;
        button.removeEventListener("click", click);
      }
    };
  }

  function tick() {
    for (const row of rows) row.tick(displayed[row.channel]);
  }
  function refresh(snapshot) {
    const previous = displayed;
    channels = snapshot;
    // Reuse the canvas row without granting background work foreground
    // ownership. Short actions keep the current indicator until revealed.
    const idle = channels.background?.showWhenIdle && channels.background.visible &&
      !channels.foreground?.visible && !channels.export?.visible;
    displayed = idle ? { ...channels, foreground: channels.background } : channels;
    const targets = new Set();
    for (const row of rows) {
      const shown = displayed[row.channel];
      if (previous[row.channel] !== shown) row.show(shown);
      const task = channels[row.channel];
      if (task?.targetId) {
        const target = document.getElementById(task.targetId);
        if (target) targets.add(target);
      }
    }
    for (const target of pending) if (!targets.has(target)) target.classList.remove("is-pending");
    for (const target of targets) if (!pending.has(target)) target.classList.add("is-pending");
    pending = targets;
    const active = [displayed.foreground, displayed.export].find(task => task?.visible);
    root.hidden = !active;
    if (active && !suspended) {
      tick();
      timer ??= windowTarget.setInterval(tick, 1000);
    } else if (timer !== null) {
      windowTarget.clearInterval(timer);
      timer = null;
    }
    const summary = active || (!channels.foreground && channels.background);
    status.hidden = !summary?.visible;
    status.classList.toggle("is-background", summary?.channel === "background");
    const text = status.hidden ? "" : describe(summary);
    if (status.textContent !== text) status.textContent = status.title = text;
  }

  function onHide(event) {
    if (!event.persisted) return dispose();
    suspended = true;
    refresh(channels);
  }
  function onShow() {
    if (!suspended) return;
    suspended = false;
    refresh(channels);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    windowTarget.removeEventListener("keydown", onKeydown);
    windowTarget.removeEventListener("pagehide", onHide);
    windowTarget.removeEventListener("pageshow", onShow);
    refresh({});
    for (const row of rows) row.dispose();
    secondary.remove();
  }
  windowTarget.addEventListener("keydown", onKeydown);
  windowTarget.addEventListener("pagehide", onHide);
  windowTarget.addEventListener("pageshow", onShow);
  const unsubscribe = activity.subscribe(refresh);
  return Object.freeze({ dispose });
}

function describe({ title, detail }) {
  return [title, detail].filter(Boolean).join(" · ");
}
