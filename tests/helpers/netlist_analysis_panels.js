// Exercise the real region commits and delegated clicks, including in bridge tests.
export function analysisPanels() {
  const writes = [];
  const ownerDocument = {
    body: { classList: { contains: () => false } },
    defaultView: { MutationObserver: class { observe() {} } },
    querySelector: () => null,
    createElement() {
      return { ownerDocument, dataset: {}, contains(element) { return element.region === this; },
        set innerHTML(html) { this.html = html; writes.push(this.dataset.reconRegion); } };
    }
  };
  function host() {
    return { hidden: false, ownerDocument, dataset: {}, childNodes: [],
      get(name) { return this.childNodes.find(node => node.dataset.reconRegion === name); },
      get innerHTML() { return this.childNodes.map(node => node.html).join(""); },
      replaceChildren(...nodes) { this.childNodes = nodes; },
      contains(target) { return target.host === this; },
      addEventListener(type, fn) {
        if (type === "click") this.click = dataset => fn({ target: { closest: () => ({ dataset, host: this }) } });
      },
      dispatchEvent() {}, querySelector: () => null };
  }
  return { panel: host(), detail: host(), writes, ownerDocument };
}

export function analysisJobs(document) {
  let serial = 0;
  return { start({ run }) {
    const abort = new AbortController();
    const context = { ...document, signal: abort.signal, jobId: ++serial };
    return { context, cancel: () => abort.abort(),
      promise: run(context).then(value => ({ status: "committed", artifact: { value } })) };
  } };
}
