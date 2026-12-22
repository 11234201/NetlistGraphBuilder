// Remain reachable even when no canvas could be committed at startup.
export function createAigGraphManager({ document, read, choose, remove, retrySave, saveFile }) {
  const get = id => document.getElementById(id);
  const dialog = get("aigGraphsDialog");
  const list = get("aigGraphsList");
  const trigger = get("aigManageGraphs");
  const notice = get("aigArchiveNotice");
  const retry = notice.querySelector("[data-aig-retry-save]");
  const review = notice.querySelector("[data-aig-recover]");
  const dismiss = notice.querySelector("[data-aig-dismiss]");
  let unsaved = false, recovering = false, unavailable = [];
  const failed = new Set();

  function syncNotice() {
    const messages = [];
    if (unsaved) messages.push("No AIG graphs are saved. Download local files in Graphs before refreshing, or remove graphs and retry.");
    const mismatches = read().graphs.filter(row => row.levelIssue);
    if (mismatches.length) messages.push("Unverified levels · " + mismatches.map(row => row.id).join(", ") + ". Review graphs to open without levels.");
    if (recovering && !mismatches.length) messages.push("AIG restore did not finish. Retry, open in Search-first or choose another graph.");
    if (unavailable.length) messages.push("Unavailable saved graphs · " + unavailable.map(row => row.id).join(", "));
    retry.hidden = !unsaved;
    review.hidden = !recovering && !unavailable.length && !mismatches.length && !unsaved;
    dismiss.hidden = recovering || !unavailable.length;
    notice.hidden = !messages.length;
    const label = messages.join(" ");
    if (notice.querySelector("span").textContent !== label) notice.querySelector("span").textContent = label;
  }

  function button(row, label, click) {
    const node = document.createElement("button");
    node.type = "button";
    node.className = "mini-button";
    node.textContent = label;
    node.addEventListener("click", click);
    row.append(node);
    return node;
  }
  function show() {
    const { graphs, limit, characters, characterLimit } = read();
    const saved = unsaved ? "No graphs saved. Download local files before refreshing." : recovering
      ? "Choose a graph to recover." : graphs.some(graph => graph.levelIssue)
        ? "Review unverified levels before opening the affected graphs." : "All graphs saved for refresh.";
    get("aigGraphsSummary").textContent = `${graphs.length} / ${limit} graphs · ${characters.toLocaleString()} / ${characterLimit.toLocaleString()} characters including levels. ${saved}`;
    list.replaceChildren();
    for (const graph of graphs) {
      const row = document.createElement("li");
      row.dataset.graphId = graph.id;
      const info = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = graph.id + " · " + graph.name;
      const detail = document.createElement("small");
      const mode = { "search-first": "Search-first", whole: "Whole", focused: "Focused" }[graph.viewMode] || "Whole";
      detail.textContent = [mode, graph.viewStyle === "standard" ? "Standard" : "Logic View",
        graph.path && "Show Path", graph.levelFileName || "No levels",
        graph.characters.toLocaleString() + " characters", graph.levelIssue && "Unverified levels"].filter(Boolean).join(" · ");
      info.append(name, detail);
      row.append(info);
      if (unsaved || graph.levelIssue) {
        if (!graph.serverGraph) button(row, "Download AIG", () => saveFile(graph.id, false));
        if (graph.levelFileName && !graph.serverLevel) button(row, "Download Level", () => saveFile(graph.id, true));
      }
      if (!graph.levelIssue && (recovering || !graph.active)) {
        button(row, recovering && graph.active ? "Retry" : "Open", () => {
          dialog.close();
          choose(graph.id, recovering, false);
        });
      } else if (!graph.levelIssue) {
        row.setAttribute("aria-current", "true");
        row.append("Active");
      }
      if (!graph.levelIssue && (recovering || failed.has(graph.id))) {
        button(row, "Search-first", () => { dialog.close(); choose(graph.id, true, true); });
      }
      if (graph.levelIssue || (graph.levelFileName && failed.has(graph.id))) {
        const open = button(row, "Open without levels", () => {
          open.hidden = true;
          const confirm = button(row, "Discard levels and open in Search-first", () => {
            dialog.close();
            choose(graph.id, true, true, true);
          });
          const cancel = button(row, "Keep levels", () => {
            confirm.remove(); cancel.remove(); open.hidden = false; open.focus();
          });
          cancel.focus();
        });
      }
      if (!recovering && graphs.length > 1) {
        const start = button(row, "Remove", () => {
          start.hidden = true;
          const confirm = button(row, "Confirm removal", () => { dialog.close(); remove(graph.id); });
          confirm.classList.add("danger-action");
          const cancel = button(row, "Cancel", () => {
            confirm.remove(); cancel.remove(); start.hidden = false; start.focus();
          });
          cancel.focus();
        });
      }
      list.append(row);
    }
    for (const { id, name } of unavailable) {
      const row = document.createElement("li");
      row.dataset.unavailable = "";
      row.textContent = `${id} · ${name} · Saved graph unavailable. Reopen the original file.`;
      list.append(row);
    }
    if (!dialog.open) dialog.showModal();
  }
  trigger.addEventListener("click", show);
  review.addEventListener("click", show);
  retry.addEventListener("click", retrySave);
  dismiss.addEventListener("click", () => { unavailable = []; syncNotice(); });
  dialog.querySelector("header button").addEventListener("click", () => dialog.close());
  return {
    chooseDrop(count, signal, netlists = 0) {
      const { graphs, limit } = read();
      if (!graphs.length || (!unsaved && graphs.length === 1 && count + netlists === 1)) return "replace";
      if (signal.aborted) return "cancel";
      const prompt = get("aigDropDialog");
      const available = limit - graphs.length;
      const append = prompt.querySelector('[value="append"]');
      append.disabled = netlists > 0 || available === 0;
      append.hidden = netlists > 0;
      get("aigDropTitle").textContent = netlists ? "Replace the AIG collection?" : "Add or replace AIG graphs?";
      get("aigDropDescription").textContent = [
        `Dropping ${count} AIG graph(s) and ${netlists} netlist(s). ${graphs.length} of ${limit} slots are occupied.`,
        unsaved && "Your current graphs are only in memory.",
        !netlists && (available === 0 ? "Remove a graph before appending." : count > available && `Only ${available} graph(s) can be appended.`),
        netlists ? "Opening any design in this batch closes the current graphs and their Level files. Drop AIG files separately to append them."
          : "Append keeps the current graphs. Replace closes them and their Level files when the first new graph opens."
      ].filter(Boolean).join(" ");
      prompt.returnValue = "cancel";
      prompt.showModal();
      return new Promise(resolve => {
        const abort = () => prompt.close("cancel");
        signal.addEventListener("abort", abort, { once: true });
        prompt.addEventListener("close", () => {
          signal.removeEventListener("abort", abort);
          resolve(signal.aborted ? "cancel" : prompt.returnValue);
        }, { once: true });
      });
    },
    refresh(graphs) {
      if (dialog.open) dialog.close();
      for (const id of failed) if (!graphs.some(graph => graph.id === id && !graph.active)) failed.delete(id);
      trigger.hidden = !graphs.length;
      recovering = false;
      if (!graphs.length) { unsaved = false; unavailable = []; }
      syncNotice();
    },
    markFailed(id) { failed.add(id); },
    recovery(missing, pending, failedId) {
      if (failedId) failed.add(failedId);
      unavailable = missing.map(({ id, name }) => ({ id, name }));
      recovering = pending;
      syncNotice();
    },
    saveState(ok) {
      const next = !ok;
      if (unsaved === next) return;
      unsaved = next;
      syncNotice();
    }
  };
}
