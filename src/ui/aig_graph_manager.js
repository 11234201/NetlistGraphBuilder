// Remain reachable even when no canvas could be committed at startup.
export function createAigGraphManager({ document, read, choose, remove, retrySave }) {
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
    if (unsaved) messages.push("AIG graphs and Level files are available only in this tab. Refreshing may lose this workspace.");
    if (recovering) messages.push("AIG restore did not finish. Retry, open in Search-first or choose another graph.");
    if (unavailable.length) messages.push("Unavailable saved graphs · " + unavailable.map(row => row.id).join(", "));
    retry.hidden = !unsaved;
    review.hidden = !recovering && !unavailable.length;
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
    get("aigGraphsSummary").textContent = `${graphs.length} / ${limit} graphs · ${characters.toLocaleString()} / ${characterLimit.toLocaleString()} characters including levels`;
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
        graph.path && "Show Path", graph.levelFileName || "No levels"].filter(Boolean).join(" · ");
      info.append(name, detail);
      row.append(info);
      if (recovering || !graph.active) {
        button(row, recovering && graph.active ? "Retry" : "Open", () => {
          dialog.close();
          choose(graph.id, recovering, false);
        });
      } else {
        row.setAttribute("aria-current", "true");
        row.append("Active");
      }
      if (recovering || failed.has(graph.id)) {
        button(row, "Search-first", () => { dialog.close(); choose(graph.id, true, true); });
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
