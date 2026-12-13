# Yosys reference adapter

This optional Linux example connects one persistent, real Yosys process to the
public [Provider v1 contract](../../docs/design/live_data_provider_contract_v1.md).
It uses Python 3.9+ standard library modules and an existing Yosys executable.
Yosys, these helper scripts and this fixture are excluded from the default
Windows offline package and the default unit suite. No core module imports them.

## Run and verify

Run the optional integration test from the repository root:

```sh
NGB_YOSYS_BINARY=/path/to/yosys npm run test:yosys-adapter
```

When Yosys is unavailable this optional command reports a skip. With Yosys
installed it drives the real `read_verilog → hierarchy → proc → opt → techmap →
abc` sequence, validates every response with `normalizeProviderResponse`, and
passes DTOs through the normal IR, default layout provider and SVG renderer.
It also verifies cancellation, write-lock `PROVIDER_BUSY`, snapshot retention,
revision SSE replay, parameter specialization and structural mapping evidence.

Add the existing browser-test environment to exercise actual SVG/Canvas and
`GUI → Selection SSE → Tcl → Yosys select/stat`:

```sh
NGB_YOSYS_BINARY=/path/to/yosys \
NGB_YOSYS_BROWSER=1 \
NGB_PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs \
NGB_CHROME=/path/to/chrome \
npm run test:yosys-adapter
```

This lane additionally needs Tcl 8.5+, Node, and the project's existing browser
test tooling. Evidence stays in ignored `dc_runs/phase4_yosys_adapter/`, including
`acceptance.json`, an offline SVG and a Canvas screenshot.

To start just the provider, provide a session token through the environment:

```sh
export NGB_PROVIDER_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
python3 -B examples/yosys_adapter/yosys_provider.py \
  --yosys /path/to/yosys --rtl examples/yosys_adapter/edge_cases.v --top adapter_top
```

The ready record contains only host, port and document revision. Launch NGB with
`--provider http://127.0.0.1:<port>` and the same environment token. The optional
`start_provider_gui.sh` wrapper works with `::ngb::StartGui`; set
`NGB_PROVIDER_URL` and make the wrapper executable before using it. It forwards
`status`, `stop` and `cmd` normally and adds the provider URL only to `start`.

## Source data and derived snapshots

The adapter reads the supplied original RTL once. It never writes a mapped `.v`
file and never invokes the NGB Verilog parser. `write_json /dev/stdout` transfers
RTLIL JSON through the persistent process pipe. All graph conversion belongs in
this optional adapter.

Older Yosys JSON backends cannot serialize processes. Snapshot capture therefore
uses `design -push-copy`, derives hierarchy and process lowering on that copy,
exports JSON to stdout, and executes `design -pop`. The live design stays at its
actual pass. `/snapshots` distinguishes `sourcePass`, `rawProcessCount` and the
`[hierarchy, proc]` derivation; a read-stage snapshot does not claim that `proc`
already ran on the live database. `stat` text is read only for these counters;
graph structure always comes from Yosys JSON.

The public fixture contains repeated parameterized instances with two widths,
`$paramod` definitions, anonymous cells, a blackbox, empty formal pin connections,
mixed constants/slices, an escaped scalar named `sig[3:0]`, and a live process.
Identity and display spelling stay separate. Binary parameter strings become
sized Verilog literals such as `32'b000...0100`, so IR consumers cannot interpret
them as decimal text. Null connections remain explicit.

## Read-only data plane and owner control

The authenticated loopback HTTP data plane exposes `/rpc` and `/events`; the
seven v1 methods and optional subscription return contract DTOs. It advertises
`revisionSnapshots` and `cellMapping` for the independent
`ngb-provider-snapshots/1.0` extension: `design.listRevisions` pages genuine
historical `getInfo` metadata and source-pass evidence; `design.getRevisionMapping`
returns scoped canonical cell groups. Connected overlapping evidence becomes one
N:M group, with bounded work and cancellation. These are structural relationships,
without a formal equivalence claim. `/snapshots` and `/mapping?from=N&to=M` remain
authenticated compatibility endpoints.

Snapshot reads pin a consistent catalogue of immutable revisions at admission.
The two Compare panes can validate occurrences and project different revisions
concurrently. Compatibility GETs read the last published catalogue and release
the publication lock before computing or sending a response. An admitted
read can finish after eviction, while a new request for that evicted revision
fails. A running synthesis write still rejects new snapshot reads with
`PROVIDER_BUSY`. The HTTP handler shares eight slots across
`design.getModuleGraph`, `design.getHierarchy` and the compatibility mapping
endpoint through response writing. Excess graph RPCs receive `PROVIDER_BUSY`
immediately. The compatibility mapping endpoint returns HTTP 503 with the same
code. Metadata and cancellation do not consume these slots.

Only the process owner can request synthesis passes through its stdin JSON pipe:

```json
{"id":"step-2","op":"pass","name":"hierarchy"}
{"id":"step-3","op":"pass","name":"proc"}
{"id":"step-4","op":"pass","name":"opt"}
```

Allowed pass names are `hierarchy`, `proc`, `opt`, `techmap`, `abc`, and `abc_clean`.
The last runs the fixed Yosys sequence `abc; clean` as one owner operation for
the mapped QA views. Plain `abc` retains its original snapshot including unused
intermediate wires. The pipe also accepts `trace-delay` (`milliseconds`, 0–3000 ms)
and `holdMs` on `pass` (0–2000 ms)
for deterministic cancellation/busy tests. They are absent from public RPC.
Successful passes publish a new immutable revision and a `revision.changed`
event. A failed operation preserves already published snapshots and emits a
bounded structured diagnostic with the original exception; RTL, JSON snapshots
and bearer credentials are excluded from diagnostics.

`shutdown`, owner-pipe EOF, SIGINT and SIGTERM share the same bounded cleanup
path and reap the owned Yosys process. Read-only owner queries `module-stats`
and `port-info` take an explicit revision plus hex module/port identities; they
return counts or the exact port declaration, without exporting a graph or RTL.
`owner_client.tcl` provides one nonblocking, bounded JSON reader with request-ID
dispatch for the [original QA helpers](qa_scenario/README.md), so pass progress,
terminal replies and asynchronous selection receipts cannot consume one another.
Each request fits on one UTF-8 line of at most 16 KiB including the final LF.
The reader discards an oversized line through its next LF and reports one
failure. The client reserves one extra slot for shutdown at capacity.

Source `tools/eda/ngb.tcl`, then `selection_bridge.tcl`, and attach the managed GUI
state to the provider's writable owner pipe:

```tcl
::yosys_ngb::Attach $stateFile $providerChannel
# Later:
::yosys_ngb::Detach $stateFile
```

The callback carries only UTF-8 hex identities. The adapter verifies the module
and object against the current snapshot and uses a Linux memfd selection list
with Yosys `select -read`, followed by real `stat`. GUI text is never evaluated
as Tcl, shell commands or a Yosys command pattern. Objects that exist only in a
derived pre-proc snapshot report `OBJECT_NOT_FOUND` when absent from the live
source stage. The optional browser test includes a pipe relay and verifies the
actual selected-cell count.

GUI selections require the committed `sourceScope` and its explicit Provider
`reference`. UI signal keys and upstream canonical names remain separate: an
escaped scalar qualified to avoid a vector-name collision is mapped using IR
signal facts, never by stripping a backslash. UI-only Join/Split objects with
`reference: null` are skipped. Historical selections are rejected before any
live selection change; failed select/stat operations restore the old selection.
Yosys selects a whole wire object for a valid interval request and reports that
interval separately as `requestedSignalSpan`; it does not invent a bit-object count.

## Bounds and current scope

- Top-module CLI names must be ordinary Verilog identifiers. Nested canonical
  names, `$paramod`, escaped names, slices and mixed connections are preserved.
- At most 16 published snapshots and 128 revision events are retained. Each
  Yosys output and HTTP response is bounded at 32 MiB; tool commands have a
  30-second budget. Trace work has an independent connectivity-visit budget.
- Module-local cone/path traces are supported. Requested cross-hierarchy traces
  return explicit hierarchy/blackbox boundaries; this example does not pretend
  to implement an in-process cross-design engine.
  Cone traversal starts both directions at the original roots and reserves their
  slots before admitting neighbors. `yosys_trace_projection.py` keeps the full
  declared interface and follows aliases that overlap selected signal intervals.
  A path retains the connected portions of its endpoints, so an unmatched
  alternative in a multi-endpoint request cannot pull in a separate branch.
  It preserves real drivers, constants and missing-driver facts without carrying
  unrelated internal aliases into the ROI. Zero-cell wire paths require a real
  shared RTLIL bit and valid endpoint direction; equal constant values are not
  connectivity evidence. The source snapshot is never modified.
  It does not advertise `traceOrderedPath`; direct RPC requests with nonempty
  `through` checkpoints fail with JSON-RPC `-32602` and preserve the snapshot.
- Yosys does not run STA. `timing.getOverlay` returns a versioned empty overlay
  with a `yosys-no-sta` run identity and never invents slack values.
- Mapping uses canonical cell names and canonical output net/bit evidence.
  Numeric bit IDs from separate Yosys JSON exports are not cross-version IDs.
  The result expresses structural correspondence, including one-to-many
  regions, and is not formal equivalence. Compare UI acceptance belongs to
  WP-17; this package proves the real-data transport and mapping input.
- The optional [C++ in-process plugin](cpp_plugin/README.md) directly captures
  RTLIL on the host thread and serves immutable snapshots without JSON export.
  Its build, tests, migration guide and recorded limits remain independent of
  the default runtime and offline packages.
