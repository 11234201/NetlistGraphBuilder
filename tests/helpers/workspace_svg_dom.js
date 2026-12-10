// Minimal SVG DOM for the actual progressive renderer/mount transaction. Tests
// inspect element identity and appended primitives without a browser dependency.
export function createWorkspaceSvgDom(rect = { left: 0, top: 0, width: 1000, height: 600 }) {
  const mounts = [];
  const classList = () => {
    const values = new Set();
    return { contains: value => values.has(value), add: (...items) => items.forEach(item => values.add(item)),
      remove: (...items) => items.forEach(item => values.delete(item)),
      toggle(value, enabled) { if (enabled ?? !values.has(value)) values.add(value); else values.delete(value); } };
  };
  const document = { createElement: () => createMount(), defaultView: null };
  function createMount() {
    const mount = { ownerDocument: document, childNodes: [], dataset: {}, isConnected: true, classList: classList(),
      clientWidth: rect.width, clientHeight: rect.height, getBoundingClientRect: () => rect,
      get firstElementChild() { return this.childNodes[0] || null; },
      replaceChildren(...children) { this.childNodes = children; for (const child of children) child.parentElement = this; },
      contains: element => mount.childNodes.includes(element),
      querySelector(selector) { return selector === "svg" ? this.firstElementChild : this.firstElementChild?.querySelector(selector); }
    };
    Object.defineProperty(mount, "innerHTML", { get: () => mount.firstElementChild?.markup || "", set(markup) {
      const bounds = /viewBox="([^"]+)"/.exec(markup)?.[1].split(" ").map(Number) || [0, 0, 640, 420];
      const attributes = new Map(), groups = new Map();
      const svg = { localName: "svg", ownerDocument: document, dataset: {}, style: {}, classList: classList(), markup,
        viewBox: { baseVal: Object.fromEntries(["x", "y", "width", "height"].map((key, index) => [key, bounds[index]])) },
        getBoundingClientRect: () => rect, hasAttribute: key => attributes.has(key),
        getAttribute: key => attributes.get(key), setAttribute: (key, value) => attributes.set(key, value),
        removeAttribute: key => attributes.delete(key), querySelector: selector => groups.get(selector) || null };
      const content = { ownerSVGElement: svg, classList: classList(), setAttribute: (key, value) => attributes.set("content:" + key, value),
        getAttribute: key => attributes.get("content:" + key) };
      content.classList.add("schematic-content");
      svg.firstElementChild = content;
      groups.set(".schematic-content", content);
      for (const name of [".edges", ".nodes"]) groups.set(name, { ownerDocument: document, writes: [],
        insertAdjacentHTML(_position, html) { this.writes.push(html); } });
      mount.replaceChildren(svg);
    } });
    mounts.push(mount);
    return mount;
  }
  return { createMount, document, mounts, rect };
}
