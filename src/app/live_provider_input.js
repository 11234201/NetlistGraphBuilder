import { createProviderClient, wasProviderRequestReported } from "../platform/provider_client.js";
import { createProviderEventStream } from "../platform/provider_events.js";
import { loadProviderDocument } from "../application/provider_document_loader.js";
import { createLiveProviderSession } from "../application/live_provider_session.js";
import { createProviderHierarchy } from "../application/provider_hierarchy.js";
import { providerDesignToDocument } from "../domains/netlist/provider_ir_adapter.js";
import { timingOverlayToDataset } from "../domains/netlist/provider_timing_adapter.js";
import { deriveTimingDataset } from "../timing/timing_freshness.js";
import { createLiveProviderStatus } from "../ui/live_provider_status.js";
import { registerProviderModuleSource } from "../domains/netlist/provider_source_registry.js";
import { errorMessage } from "../foundation/log_details.js";
import { PROVIDER_SNAPSHOT_EXTENSION_CODEC } from "../contracts/provider_snapshot_extension.js";

// Browser composition for a source lifetime. The application session owns
// revisions/timing, while the port alone installs source and presentation state.
export function createLiveProviderInput({ windowTarget: w, document, providerPort, token, importRequests,
  context, loadText, setStatus, logProcess, activity }) {
  let request, active, loadingClient, disposed = false;
  const headers = () => ({ authorization: "Bearer " + token });
  function report(error, scope) {
    if (disposed || error?.name === "AbortError" || error?.code === "CANCELLED" || wasProviderRequestReported(error)) return;
    try { logProcess("error", "import", "Could not load live design", {
      operation: "provider.import", code: error.code || "provider.import-failed",
      documentId: scope.documentId, documentRevision: scope.sourceRevision, page: scope.page, error
    }, { onlyIfUnreported: true }); } catch { /* Diagnostics cannot replace the original result. */ }
  }
  async function start(refresh = false) {
    if (disposed || new URLSearchParams(w.location.search).get("provider") !== "1") return;
    const ticket = importRequests.begin({ operation: refresh ? "provider.refresh" : "provider.import",
      title: refresh ? "Refreshing live design" : "Opening live design", phase: "connecting", detail: "Connecting to provider" });
    request = ticket;
    const current = () => !disposed && request === ticket && ticket.isCurrent();
    let scope = {}, candidate, client, installed = false;
    try {
      scope = context();
      active?.setLoading(true);
      const response = await w.fetch("/api/provider/config", { headers: headers(), signal: ticket.signal, credentials: "same-origin" });
      if (!response.ok) throw Object.assign(new Error("Live Provider configuration is unavailable"), { code: "provider.unreachable" });
      const config = await response.json();
      if (!current() || !config.enabled) return;
      if (config.protocol !== "ngb-provider/1.0") throw Object.assign(new Error("Unsupported live Provider protocol"), { code: "provider.invalid-dto" });
      const sourceCurrent = () => !disposed && (installed ? active === candidate && providerPort?.readSource()?.documentId === candidate.documentId &&
        providerPort?.readSource()?.sourceRevision === candidate.sourceRevision : current());
      client = createProviderClient({ fetch: w.fetch.bind(w), headers, logProcess, isCurrent: sourceCurrent });
      loadingClient = client;
      setStatus("Loading live design…");
      const result = await loadProviderDocument({ client, toDocument: providerDesignToDocument, signal: ticket.signal,
        onProgress: ticket.update,
        context: { documentId: scope.documentId, documentRevision: scope.sourceRevision, page: scope.page,
          sessionId: scope.sessionId || "single:primary", moduleName: scope.moduleName, side: scope.activeSide }, isCurrent: current });
      if (!current()) return;
      const previousDocument = providerPort?.readSource();
      if (refresh && active && result.info.designId === active.designId && result.info.sourceRevision < active.session.availableRevision())
        throw Object.assign(new Error("The Provider has not made the announced revision available"), { code: "provider.stale-revision" });
      const sameSource = previousDocument?.documentId === result.document.documentId && previousDocument.sourceRevision === result.document.sourceRevision;
      if (!sameSource) await loadText(null, { kind: "netlist", label: result.label, request: ticket, preparedDocument: result.document,
        preparedView: refresh ? providerPort?.readRefreshView() : undefined });
      if (!current() || !providerPort) return;
      const sourceDocument = providerPort.readSource();
      if (sourceDocument?.documentId !== result.document.documentId || sourceDocument.sourceRevision !== result.document.sourceRevision)
        throw Object.assign(new Error("Live design installation was superseded"), { name: "AbortError" });
      const controller = new AbortController(), releases = [];
      let session, status, removeSource, stopped = false, statusModel = {};
      candidate = { documentId: sourceDocument.documentId, sourceRevision: sourceDocument.sourceRevision, designId: result.info.designId,
        get session() { return session; }, get hierarchy() { return session?.hierarchy; },
        setLoading(loading) { status?.render({ ...statusModel, loading }); },
        dispose() {
          if (stopped) return;
          stopped = true; controller.abort(); session?.dispose(); client.close();
          for (const release of releases) release();
          status?.dispose(); removeSource?.();
          if (active === candidate) active = null;
        }
      };
      status = document?.getElementById("statusBar") ? createLiveProviderStatus({ statusBar: document.getElementById("statusBar"),
        onRefresh: () => start(true), onTiming: () => session.refreshTiming({ foreground: true }).catch(() => {}) }) : null;
      session = createLiveProviderSession({ client, activity, info: result.info, capabilities: result.capabilities,
        documentId: sourceDocument.documentId, modules: sourceDocument.model.modules, signal: controller.signal,
        isCurrent: sourceCurrent, port: providerPort, makeHierarchy: options => createProviderHierarchy({ ...options, activity }),
        makeEvents: options => createProviderEventStream({ ...options, fetch: w.fetch.bind(w), headers }),
        toTimingDataset: timingOverlayToDataset, deriveTimingDataset,
        renderStatus: model => { statusModel = model; status?.render(model); },
        logProcess, wasReported: wasProviderRequestReported });
      for (const module of sourceDocument.model.modules) releases.push(registerProviderModuleSource(module,
        { client, info: result.info, documentId: sourceDocument.documentId, isCurrent: sourceCurrent,
          signal: controller.signal, capabilities: result.capabilities.capabilities,
          availableRevision: () => session.availableRevision() }));
      const detachSnapshots = status && providerPort.attachSnapshots?.({ parent: status.element,
        info: result.info, capabilities: result.capabilities, readView: () => providerPort.readView(),
        createClient: overrides => createProviderClient({ fetch: w.fetch.bind(w), headers,
          logProcess(level, phase, message, details, options) {
            if (details.providerMethod === "design.getRevisionMapping") return logProcess("warning", "navigation", message,
              { ...details, operation: "compare.mapping", code: "compare.mapping-partial", providerErrorCode: details.code, outcome: "heuristic-fallback" }, options);
            if (details.providerMethod === "timing.getOverlay") return logProcess("warning", "timing", message,
              { ...details, operation: "compare.snapshot.timing", code: "compare.snapshot-timing-unavailable", providerErrorCode: details.code }, options);
            return logProcess(level, phase, message, details, options);
          },
          ...overrides, codecs: [PROVIDER_SNAPSHOT_EXTENSION_CODEC] }) });
      if (detachSnapshots) releases.push(detachSnapshots);
      const previous = active; active = candidate; installed = true;
      removeSource = providerPort.installSource(candidate);
      if (previous !== candidate) previous?.dispose();
      ticket.finish?.();
      await session.start();
    } catch (error) {
      if (!current()) return;
      report(error, scope);
      if (error?.name !== "AbortError" && error?.code !== "CANCELLED") setStatus(errorMessage(error));
    } finally {
      ticket.finish?.();
      if (!installed) { candidate?.dispose(); client?.close(); }
      if (loadingClient === client) loadingClient = null;
      if (request === ticket) active?.setLoading(false);
    }
  }
  return Object.freeze({ start,
    dispose() { disposed = true; request?.cancel(); loadingClient?.close(); active?.dispose(); }
  });
}
