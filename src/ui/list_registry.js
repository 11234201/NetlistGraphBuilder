// Ownership follows the mounted host, including panels replaced by innerHTML.
// Never retain a document, its row callbacks or a stale visibility snapshot.
function registry(attribute) {
  const sources = new WeakMap();
  function register(element, read) {
    element.setAttribute(attribute, "");
    sources.set(element, read);
    return () => {
      if (sources.get(element) !== read) return;
      sources.delete(element);
      element.removeAttribute(attribute);
    };
  }
  function* entries(doc) {
    for (const host of doc.querySelectorAll("[" + attribute + "]")) {
      if (host.closest("[hidden],[inert],details:not([open])")) continue;
      const read = sources.get(host);
      if (read) yield* read();
    }
  }
  return { register, entries };
}

export const { register: registerListProvider, entries: panelLists } = registry("data-list-provider");
export const { register: registerDisclosureProvider, entries: panelDisclosures } = registry("data-disclosure-provider");
