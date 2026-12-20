// Decode the active graph through the same migration and validation as startup.
export async function readAigArchive(page) {
  return page.evaluate(async () => {
    const { createAigCollectionStorage } = await import("/src/persistence/aig_collection_storage.js");
    const saved = createAigCollectionStorage(() => sessionStorage).load();
    const graph = saved?.entries.find(entry => entry.id === saved.activeId);
    return graph ? { ...graph.view, graphId: graph.id, source: graph.source } : null;
  });
}
