import { createProviderClient, wasProviderRequestReported } from "../platform/provider_client.js";
import { createProviderEventStream } from "../platform/provider_events.js";
import { loadProviderDocument } from "../application/provider_document_loader.js";
import { createLiveProviderSession } from "../application/live_provider_session.js";
import { createProviderHierarchy } from "../application/provider_hierarchy.js";
import { providerDesignToDocument } from "../domains/netlist/provider_ir_adapter.js";
import { timingOverlayToDataset } from "../domains/netlist/provider_timing_adapter.js";
import { deriveTimingDataset } from "../timing/timing_freshness.js";
import { createLiveProviderStatus } from "../ui/live_provider_status.js";
import { getProviderModuleSource, registerProviderModuleSource, shareProviderModuleSource } from "../domains/netlist/provider_source_registry.js";
import { createProviderModuleCache } from "../domains/netlist/provider_module_cache.js";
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
      operation: "provider.import", code: error?.code || "provider.import-failed",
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
    const pending = new AbortController();
    const startupStatus = message => {
      if (!refresh && !scope.documentId && !disposed && request === ticket && ticket.isLatest()) {
        setStatus(message + " Open a netlist or reconnect from the launcher.");
      }
    };
    try {
      scope = context();
      active?.setLoading(true);
      const response = await w.fetch("/api/provider/config", { headers: headers(), signal: ticket.signal, credentials: "same-origin" });
      if (!response.ok) throw Object.assign(new Error("Live Provider configuration is unavailable"), { code: "provider.unreachable" });
      const config = await response.json();
      if (!current()) return;
      if (!config.enabled) { startupStatus("Live Provider is disabled."); return; }
      if (config.protocol !== "ngb-provider/1.0") throw Object.assign(new Error("Unsupported live Provider protocol"), { code: "provider.invalid-dto" });
      const sourceCurrent = () => !disposed && (installed ? active === candidate && providerPort?.readSource()?.documentId === candidate.documentId &&
        providerPort?.readSource()?.sourceRevision === candidate.sourceRevision : current());
      client = createProviderClient({ fetch: w.fetch.bind(w), headers, logProcess, isCurrent: sourceCurrent });
      loadingClient = client;
      setStatus("Loading live design…");
      const refreshView = refresh ? providerPort?.readRefreshView() : undefined;
      const result = await loadProviderDocument({ client, toDocument: providerDesignToDocument, signal: ticket.signal, refreshView,
        onProgress: ticket.update, startup: !refresh,
        context: { documentId: scope.documentId, documentRevision: scope.sourceRevision, page: scope.page,
          sessionId: scope.sessionId || "single:primary", moduleName: scope.moduleName, side: scope.activeSide }, isCurrent: current });
      if (!current()) return;
      const previousDocument = providerPort?.readSource();
      if (refresh && active && result.info.designId === active.designId && result.info.sourceRevision < active.session.availableRevision())
        throw Object.assign(new Error("The Provider has not made the announced revision available"), { code: "provider.stale-revision" });
      const sameSource = previousDocument?.documentId === result.document.documentId && previousDocument.sourceRevision === result.document.sourceRevision;
      let session;
      const lazy = result.skeleton && { root: result.info.topModules[0], limits: result.capabilities.limits,
        moduleAt: (root, path) => session?.hierarchy.moduleAt(root, path),
        cache: createProviderModuleCache(), currentModule: providerPort?.readProviderProjection, logProcess };
      // A refresh computes its candidate before the new source is installed.
      // Give only that unpublished document a temporary, cancellable lease.
      if (lazy && !sameSource) for (const module of result.document.model.modules)
        registerProviderModuleSource(module, { client, info: result.info, documentId: result.document.documentId,
          isCurrent: current, signal: pending.signal, capabilities: result.capabilities.capabilities, lazy });
      if (!sameSource) await loadText(null, { kind: "netlist", label: result.label, request: ticket, preparedDocument: result.document,
        preparedView: refreshView });
      if (!current() || !providerPort) return;
      const sourceDocument = providerPort.readSource();
      if (sourceDocument?.documentId !== result.document.documentId || sourceDocument.sourceRevision !== result.document.sourceRevision)
        throw Object.assign(new Error("Live design installation was superseded"), { name: "AbortError" });
      const controller = new AbortController(), releases = [];
      let status, removeSource, stopped = false, statusModel = {};
      candidate = { documentId: sourceDocument.documentId, sourceRevision: sourceDocument.sourceRevision, designId: result.info.designId,
        get session() { return session; }, get hierarchy() { return session?.hierarchy; },
        setLoading(loading) { status?.render({ ...statusModel, loading }); },
        dispose() {
          if (stopped) return;
          stopped = true; controller.abort(); session?.dispose(); client.close(); lazy?.cache.clear();
          for (const release of releases) release();
          status?.dispose(); removeSource?.();
          if (active === candidate) active = null;
        }
      };
      status = document?.getElementById("statusBar") ? createLiveProviderStatus({ statusBar: document.getElementById("statusBar"),
        onRefresh: () => start(true), onTiming: () => session.refreshTiming({ foreground: true }).catch(() => {}) }) : null;
      session = createLiveProviderSession({ client, activity, info: result.info, capabilities: result.capabilities,
        documentId: sourceDocument.documentId, modules: sourceDocument.model.modules, signal: controller.signal,
        isCurrent: sourceCurrent, port: providerPort, makeHierarchy: options => createProviderHierarchy({ ...options, activity, skeleton: result.skeleton }),
        makeEvents: options => createProviderEventStream({ ...options, fetch: w.fetch.bind(w), headers }),
        toTimingDataset: timingOverlayToDataset, deriveTimingDataset,
        renderStatus: model => { statusModel = model; status?.render(model); },
        logProcess, wasReported: wasProviderRequestReported });
      const currentModule = sameSource && lazy && providerPort.readProviderModule?.();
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
      // Registering a module retires its previous lease immediately. Do not
      // touch the displayed revision until the host accepts this candidate.
      const previous = active;
      removeSource = providerPort.installSource(candidate);
      active = candidate; installed = true;
      for (const module of sourceDocument.model.modules) releases.push(registerProviderModuleSource(module,
        { client, info: result.info, documentId: sourceDocument.documentId, isCurrent: sourceCurrent,
          signal: controller.signal, capabilities: result.capabilities.capabilities, lazy,
          availableRevision: () => session.availableRevision() }));
      // The active deep module can be outside the first directory page.
      if (currentModule && !sourceDocument.model.modules.includes(currentModule))
        shareProviderModuleSource(currentModule, getProviderModuleSource(sourceDocument.model.modules[0]));
      if (previous !== candidate) previous?.dispose();
      ticket.finish?.();
      // The lazy document is already navigable. Neither the SSE handshake
      // nor background timing should delay a queued first focus or path.
      // The session owns subscription/timing diagnostics on either path.
      if (lazy) void session.start().catch(() => {});
      else await session.start();
    } catch (error) {
      if (!current()) return;
      report(error, scope);
      if (error?.name === "AbortError" || error?.code === "CANCELLED") startupStatus("Live import cancelled.");
      else if (!refresh && !scope.documentId) startupStatus(errorMessage(error));
      else setStatus(errorMessage(error));
    } finally {
      pending.abort();
      ticket.finish?.();
      if (!installed) { candidate?.dispose(); client?.close(); }
      if (loadingClient === client) loadingClient = null;
      if (request === ticket) active?.setLoading(false);
      if (ticket.signal.aborted && ticket.signal.reason !== "superseded") startupStatus("Live import cancelled.");
    }
  }
  return Object.freeze({ start,
    dispose() { disposed = true; request?.cancel(); loadingClient?.close(); active?.dispose(); }
  });
}
