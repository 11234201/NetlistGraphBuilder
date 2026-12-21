export function renderAigEmptyView(host, empty, actions) {
  const doc = host.ownerDocument;
  const panel = doc.createElement("div");
  panel.className = "search-first-empty";
  panel.dataset.aigEmpty = empty.reason;
  panel.setAttribute("role", "region");
  panel.setAttribute("aria-label", empty.title);
  const heading = doc.createElement("strong");
  heading.textContent = empty.title;
  const body = doc.createElement("span");
  body.textContent = empty.message;
  panel.append(heading, body);
  const controls = doc.createElement("div");
  controls.className = "empty-view-actions";
  function action(label, run) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = controls.childElementCount ? "mini-button" : "mini-button primary-action";
    button.textContent = label;
    button.addEventListener("pointerdown", event => event.stopPropagation());
    button.addEventListener("click", run);
    controls.append(button);
  }
  if (empty.reason === "outside") action("Show full path", actions.showPath);
  if (empty.reason === "disconnected") action("Edit endpoints", actions.edit);
  else if (empty.reason !== "indexed") action("Search for a root", actions.roots);
  if (controls.childElementCount) panel.append(controls);
  host.append(panel);
}
