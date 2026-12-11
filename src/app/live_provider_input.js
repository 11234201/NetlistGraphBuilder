import { createProviderClient, wasProviderRequestReported } from "../platform/provider_client.js";
import { loadProviderDocument } from "../application/provider_document_loader.js";
import { providerDesignToDocument } from "../domains/netlist/provider_ir_adapter.js";
import { errorMessage } from "../foundation/log_details.js";

export function createLiveProviderInput({ windowTarget: w, token, importRequests, context, loadText, setStatus, logProcess }) {
  let request, client, disposed = false;
  const headers = () => ({ authorization: "Bearer " + token });
  function report(error, scope) {
    if (disposed || error?.name === "AbortError" || error?.code === "CANCELLED" || wasProviderRequestReported(error)) return;
    try { logProcess("error", "import", "Could not load live design", {
      operation: "provider.import", code: error.code || "provider.import-failed", error,
      documentId: scope.documentId, documentRevision: scope.sourceRevision, page: scope.page
    }, { onlyIfUnreported: true }); } catch { /* Diagnostics cannot replace the original result. */ }
  }
  return Object.freeze({
    async start() {
      if (disposed || new URLSearchParams(w.location.search).get("provider") !== "1") return;
      const ticket = importRequests.begin();
      request = ticket;
      const current = () => !disposed && request === ticket && ticket.isCurrent();
      let scope = {};
      try {
        scope = context();
        const response = await w.fetch("/api/provider/config", { headers: headers(), signal: ticket.signal, credentials: "same-origin" });
        if (!response.ok) throw Object.assign(new Error("Live Provider configuration is unavailable"), { code: "provider.unreachable" });
        const config = await response.json();
        if (!current() || !config.enabled) return;
        if (config.protocol !== "ngb-provider/1.0") throw Object.assign(new Error("Unsupported live Provider protocol"), { code: "provider.invalid-dto" });
        client = createProviderClient({ fetch: w.fetch.bind(w), headers, logProcess, isCurrent: current });
        setStatus("Loading live design…");
        const result = await loadProviderDocument({ client, toDocument: providerDesignToDocument, signal: ticket.signal,
          context: { documentId: scope.documentId, documentRevision: scope.sourceRevision,
            sessionId: scope.sessionId || "single:primary", moduleName: scope.moduleName, side: scope.activeSide }, isCurrent: current });
        if (!current()) return;
        await loadText(null, { kind: "netlist", label: result.label, request: ticket, preparedDocument: result.document });
      } catch (error) {
        if (!current()) return;
        report(error, scope);
        if (error?.name !== "AbortError" && error?.code !== "CANCELLED") setStatus(errorMessage(error));
      }
    },
    dispose() { disposed = true; request?.cancel(); client?.close(); }
  });
}
