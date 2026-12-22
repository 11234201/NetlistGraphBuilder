// The same catalogue is used at execution and by the offline receipt verifier.
// Each exception is mandatory, including its source, scenario, level and count.
const workflows = ["regressions", "timing", "analysis-compare", "navigation", "search"];
const eventHosts = ["node", "python", "native"];
const protocolHosts = ["npm", "python", "elf"];
const launcherScopes = {
  remote_protocol: protocolHosts,
  selection_events: eventHosts,
  selection_browser: eventHosts,
  yosys_workflow_regressions: workflows,
  yosys_adapter: ["run", "identity"],
  selection_events_tcl_e2e: ["test_native_managed_session_callback"],
  yosys_qa_helpers_e2e: [
    "test_busy_cleanup_is_bounded_and_stops_owned_processes",
    "test_explicit_launcher_handles_all_commands_and_node_fallback_remains",
    "test_init_rejects_bad_binary_before_provider_and_rolls_back_partial_start",
    "test_passes_async_selection_failure_and_original_error",
    "test_shell_sigkill_stops_gui_provider_and_yosys"
  ]
};
const pages = {
  yosys_adapter: ["canvas", "adapter", "identity"],
  yosys_qa_scenario: ["scenario", "scenario-svg"],
  yosys_qa_history_pages: ["history", "peer"],
  yosys_qa_helpers_large: ["large"],
  yosys_qa_online_large: ["online"],
  yosys_qa_read_selection: ["read"],
  yosys_workflow_regressions: [...workflows, "timing-svg", "timing-svg"],
  live_provider: ["live", "live-svg"],
  selection_browser: eventHosts
};

const tclStreams = {
  yosys_adapter: ["adapter", "adapter", "adapter", "shell", "identity"],
  yosys_qa_scenario: ["provider", "provider", "raw-abc"],
  yosys_qa_history_pages: ["history"],
  yosys_qa_helpers_large: ["large"],
  yosys_qa_online_large: ["online"],
  yosys_qa_read_selection: ["owner", "shell"],
  yosys_workflow_regressions: workflows,
  yosys_qa_helpers_e2e: [
    "test_busy_cleanup_is_bounded_and_stops_owned_processes",
    "test_explicit_launcher_handles_all_commands_and_node_fallback_remains",
    "test_explicit_launcher_handles_all_commands_and_node_fallback_remains",
    "test_init_rejects_bad_binary_before_provider_and_rolls_back_partial_start",
    "test_owner_correlates_duplicate_unknown_replies_and_wakes_on_eof",
    "test_owner_discards_entire_oversize_records_before_next_command",
    "test_owner_eof_and_sigterm_reap_yosys", "test_owner_eof_and_sigterm_reap_yosys",
    "test_passes_async_selection_failure_and_original_error", "test_shell_sigkill_stops_gui_provider_and_yosys",
    "test_path_resolution_rejects_changed_core_scope"
  ],
  selection_events_tcl_e2e: ["test_callback_failure_keeps_stream_and_deduplicates_diagnostics",
    "test_invalid_json_diagnostic_and_idempotent_cleanup", "test_native_managed_session_callback",
    "test_nonblocking_callback_reconnect_replay_and_release"]
};

const expected = {
  live_provider: {
    "process/live/invalid-json/error/provider.invalid-dto": 1,
    "process/live/busy/warning/provider.busy": 1,
    "process/live/stale/warning/timing.stale-revision": 1
  },
  selection_browser: {
    "console/node/transport/error/workbench.http-503": 1,
    "process/node/transport/warning/events.disconnected": 1
  },
  yosys_adapter: {
    "backend/adapter/error/adapter.failed": 2, // invalid hierarchy cursor and unsupported ordered path
    "backend/adapter/warning/STALE_REVISION": 1,
    "backend/shell/warning/events.disconnected": 1,
    "process/identity/blackbox/warning/hierarchy.pin-unresolved": 1
  },
  yosys_qa_helpers_large: { "backend/large/warning/qa.large.preflight.failed": 1 },
  yosys_qa_online_large: { "backend/online/history-rejected/warning/STALE_REVISION": 1 },
  yosys_qa_read_selection: { "backend/owner/warning/OBJECT_NOT_FOUND": 1 },
  yosys_workflow_regressions: {
    "process/regressions/busy/warning/provider.busy": 1,
    "process/regressions/golden-feedback/warning/show-path.partial": 1,
    "process/regressions/golden-rejected/error/GOLDEN_SOURCE_MISMATCH": 1,
    "process/timing/reconvergence/error/reconvergence.presentation.failed": 1,
    "process/timing/timing-mismatch/warning/timing.partial-match": 1,
    "process/timing/conflicting-scopes/error/INVALID_ARGUMENT": 1,
    "process/timing/local-feedback/warning/show-path.partial": 1,
    "process/timing/unsupported-boundary/warning/show-path.partial": 1,
    "process/timing/restored-feedback/warning/show-path.partial": 1,
    "backend/analysis-compare/history-rejected/warning/STALE_REVISION": 1,
    "backend/navigation/history-rejected/warning/STALE_REVISION": 1,
    "process/navigation/blackbox/warning/hierarchy.pin-unresolved": 1,
    "process/navigation/eviction/warning/provider.stale-revision": 1
  },
  selection_events_tcl_e2e: {
    "backend/test_callback_failure_keeps_stream_and_deduplicates_diagnostics/warning/events.callback-failed": 1,
    "backend/test_invalid_json_diagnostic_and_idempotent_cleanup/warning/events.disconnected": 1,
    "backend/test_nonblocking_callback_reconnect_replay_and_release/warning/events.disconnected": 1
  },
  yosys_qa_helpers_e2e: {
    "backend/test_path_resolution_rejects_changed_core_scope/warning/qa.path.show.failed": 1,
    "backend/test_init_rejects_bad_binary_before_provider_and_rolls_back_partial_start/warning/qa.init-failed": 1,
    "backend/test_owner_correlates_duplicate_unknown_replies_and_wakes_on_eof/warning/owner.unexpected-reply": 2,
    "backend/test_owner_discards_entire_oversize_records_before_next_command/error/adapter.failed": 2,
    "backend/test_owner_eof_and_sigterm_reap_yosys/error/adapter.failed": 2,
    "backend/test_passes_async_selection_failure_and_original_error/error/adapter.failed": 4
  }
};

// The protocol deliberately sends rejected operations to every host. Python
// and ELF additionally log HTTP status codes. ELF also logs control replies.
function hostFailures(id, scope, add) {
  const protocol = id === "remote_protocol";
  const errors = protocol ? {
    // The shell lane additionally rejects 4 bad clients, 4 non-shell commands,
    // 2 private receipt reads, 3 invalid combinations, a forged event, a bad
    // context update, and malformed poll, grant and ack messages.
    // The file IR lane rejects stale capabilities, foreign page references,
    // changed files and obsolete raw transport, and parses a malformed library.
    ACCESS_DENIED:37, EACCES:2, EEXIST:1, EFBIG:1, ENOENT:1, FILE_CHANGED:3, FILE_LIMIT:2,
    UNAVAILABLE:9, "liberty.syntax-error":1,
    INVALID_ARGUMENT:9, INVALID_SIDE:1, NAME_CONFLICT:1, PAGE_REQUIRED:1, PAGE_UNAVAILABLE:1,
    STALE_DOCUMENT:6, UNKNOWN_REQUEST:1, REQUEST_LIMIT:1, PAGE_NOT_CONNECTED:1
  } : { ACCESS_DENIED:1, UNAUTHORIZED:2, INVALID_ARGUMENT:3 };
  for (const [code, count] of Object.entries(errors)) {
    const warning = scope === "native" && ["ACCESS_DENIED", "UNAUTHORIZED"].includes(code);
    add("backend", scope, warning ? "warning" : "error", code, count);
  }
  if (scope === "node" || scope === "npm") return;
  const responses = protocol ? {400:scope === "elf" ? 68 : 52, 403:36} : {400:3, 401:2, 403:1};
  for (const [status, count] of Object.entries(responses)) add("backend", scope, "warning", "http." + status, count);
}

// A scope covers the real browser context and its exact launcher log folder.
// CLI rejects, browser HTTP errors and Process Log failures are independent.
function fileIrDiagnostics(add) {
  const cases = {
    standard:{pages:4, ready:7, badRequests:1, exits:3,
      parse:{"liberty.syntax-error":1}, warnings:{"netlist.connections-partial":2}},
    netlist:{pages:2, ready:5, badRequests:1, exits:0, parse:{FILE_CHANGED:1}},
    attachment:{pages:3, ready:4, badRequests:4, exits:3, parse:{INPUT_PARSE_FAILED:4}},
    aig:{pages:2, ready:5, badRequests:4, exits:6,
      parse:{"aig.unsupported-aiger":2, "aig.invalid-input":1},
      process:{"aig.level-ci-domain":1, AMBIGUOUS_LEVEL_TARGET:1, "aig.level-unknown-point":2},
      warnings:{"aig.level-mismatch":1}}
  };
  for (const host of ["node", "python", "elf"]) {
    for (const [scenario, sample] of Object.entries(cases)) {
      const scope = host + "-" + scenario;
      for (const code of ["attached", "closed"]) {
        add("console", scope, "info", code, sample.pages);
        add("backend", scope, "info", code);
      }
      add("backend", scope, "info", "terminal");
      add("process", scope, "info", "log.ready", sample.ready);
      add("console", scope, "error", "workbench.http-400", sample.badRequests);
      if (host !== "node") add("backend", scope, "warning", "http.400", sample.badRequests);
      // ELF also logs the rejected job cancel after the shared read started.
      if (host === "elf" && scenario === "standard") add("backend", scope, "warning", "http.400");
      if (scenario === "attachment") {
        add("backend", scope, "error", "ACCESS_DENIED");
        if (host !== "node") add("backend", scope, "warning", "http.403");
      }
      if (sample.exits) add("backend", scope, "error", "process.exit", sample.exits);
      if (scenario === "aig") add("backend", scope, "error", "FILE_CHANGED");
      for (const [code,count] of Object.entries(sample.parse)) {
        add("process", scope, "error", code, count);
        add("backend", scope, "error", code, count);
      }
      for (const [code,count] of Object.entries(sample.process || {})) add("process", scope, "error", code, count);
      for (const [code,count] of Object.entries(sample.warnings || {})) add("process", scope, "warning", code, count);
    }
  }
}

export function expectedDiagnostics(id) {
  const result = {...expected[id]};
  function add(source, scope, level, code, count = 1) {
    const key = [source,scope,level,code].join("/");
    result[key] = (result[key] || 0) + count;
  }
  add("backend", "runner", "info", "checked");
  if (id === "server_file_ir") fileIrDiagnostics(add);
  for (const page of pages[id] || []) {
    add("console", page, "info", "attached");
    add("console", page, "info", "closed");
    if (!page.endsWith("-svg")) add("process", page, "info", "log.ready");
  }
  for (const name of tclStreams[id] || []) {
    add("backend", name, "info", "attached");
    add("backend", name, "info", "closed");
  }
  const hosts = launcherScopes[id] ?? (pages[id] ? ["launcher"] : []);
  for (const host of hosts) {
    add("backend", host, "info", "terminal");
    if (id === "remote_protocol" || id === "selection_events") hostFailures(id, host, add);
  }
  return result;
}

export function diagnosticMismatch(id, actual) {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return "missing diagnostic evidence";
  const required = expectedDiagnostics(id);
  const mismatch = [];
  for (const key of new Set([...Object.keys(required), ...Object.keys(actual)])) {
    if (!Object.hasOwn(required, key) || !Object.hasOwn(actual, key) || actual[key] !== required[key]) {
      const safe = /^[\w./-]{1,200}$/.test(key) ? key : "invalid diagnostic key";
      mismatch.push(safe + " expected " + (required[key] ?? 0) + ", observed " +
        (Number.isSafeInteger(actual[key]) ? actual[key] : "missing/invalid"));
    }
    if (mismatch.length === 5) break;
  }
  return mismatch.join(", ");
}
