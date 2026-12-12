// The pinned UMD bundle needs a classic Worker and its local importScripts.
// Load the shared ES module protocol only when the first request arrives.
self.onmessage = event => {
  import("../foundation/worker_request.js").then(({ serveWorker }) => {
    serveWorker(self, (graph, onProgress) => {
      self.importScripts("../../vendor/elkjs-0.11.1/lib/elk.bundled.js");
      if (typeof self.ELK !== "function") {
        throw Object.assign(new Error("Vendored ELK did not expose its constructor"), { code: "ELK_CONSTRUCTOR_MISSING" });
      }
      // elkjs 0.11.1 tests typeof document when it initializes the embedded
      // engine. Select its in-process adapter here so that the engine does not
      // take over this Worker's message port. No DOM operations are involved.
      let elk;
      self.document = null;
      try { elk = new self.ELK(); }
      finally { delete self.document; }
      onProgress({ phase: "layout.elk", detail: "Running ELK" });
      return elk.layout(graph);
    });
    return self.onmessage(event);
  }).catch(error => queueMicrotask(() => { throw error; }));
};
