# Project development constraints

Read this file before changing the repository. Use `docs/DEBUGGING.md` to find the owning boundary,
required document sections, and focused tests; combine routes for cross-layer changes and expand
the context when ownership is unclear. For netlist, layout, rendering, or canvas work, also read the
shared rules and applicable sections of `docs/skills/netlist-schematic/SKILL.md`.
Read plans when changing scope, implementing planned work, or tracing a historical decision;
ordinary local fixes do not require every stage plan. All constraints below remain mandatory.

## Repository contract

- Keep the runtime offline and dependency-light. Browser code is native ES modules served directly;
  do not assume a bundler or package installation step. ELK is vendored under `vendor/`.
- Preserve the data-flow boundary:
  `parser -> netlist IR -> inference/analysis -> layout -> render -> UI`.
- Keep parser output structural. Cell/pin inference, alias normalization, display transforms, layout,
  and UI state do not belong in the parser.
- Treat Netlist IR and automatic provider output as source data. Cone, hub, collapse, timing, and
  manual-layout operations produce derived graphs or explicit overrides; they must not silently mutate
  their inputs.
- Keep Single and Compare behavior on shared helpers/workspace boundaries. Do not fix one canvas by
  copying graph preparation, viewport, pointer, or override logic into another handler.
- Preserve canonical identifiers and display names separately, including escaped and hierarchical names.
  Escape user/netlist-controlled text before inserting it into HTML or SVG.

## Product scope decision (2026-09-14)

- Group-collapse is retired from the product roadmap. Do not add new collapse/expand behavior, optimize
  collapsed graphs, or use collapsed-graph measurements as acceptance evidence for later work.
- Keep existing collapse fields and loaders only as a backward-compatibility boundary until an explicit
  removal task is approved. New runtime, performance, and mapped-case work must use the full graph,
  Search-first, or Focused views instead.

## Layout providers

- AnchorLayered is the default. One failed AnchorLayered operation may try ELK once. Explicit ELK
  requests stop when ELK fails, and cancelled operations stop without fallback.
- Keep retired Simple preferences at the persisted-configuration migration boundary and reject
  explicit requests for the retired engine. Historical evidence is recorded in
  `docs/plans/simple_layout_freeze_baseline.md`.
- Product mapped tests and benchmarks must default to `DEFAULT_LAYOUT_PROVIDER_ID` from
  `src/layout/providerDefaults.js`, report the selected provider, and preserve explicit active
  provider overrides.

## Debug editing (2026-12-10)

- Adjust, node dragging/resizing, instance properties and pin-direction editing are Debug-only.
  Enable explicitly with `?debug=1`; normal pages default to disabled. Do not persist or restore this
  capability from Session/Golden, and gate remote `adjust` commands as well as UI/controller entry points.
- Preserve shared positioned routing, automatic bus Join placement, and old Session/Golden overrides.
  Golden, SVG export, Reset view overrides, Route net and Cell Config retain their independent roles.
- Wire spacing is retired: remove active controls/commands and ignore legacy `wireLanePitch` input
  at policy normalization. Cell spacing remains supported.

## Layout and performance invariants

- Layout and routing results must not depend on parser statement order or raw node/edge array order.
  Use stable topology keys and add permutation tests when changing ordering behavior.
- Route search must stay bounded. Do not add graph-size-proportional retry loops, all-pairs scans, or
  edge-count cliffs. Shared spatial indexes narrow candidates; geometry validation remains authoritative.
- Put hard routing rules in the shared orthogonal-routing/validation boundary. Put preferences in named
  candidate and scoring policies. Never repair a fixture with instance-name or coordinate special cases.
- Normalize layout policy, node overrides, and route limits at their owning boundaries. Algorithms must
  not introduce private coercion ranges or magic costs.
- Pointer and wheel hot paths may update lightweight preview DOM and transforms only. Coalesce high-rate
  events per animation frame; do not run a layout provider, rebuild the graph, render the full SVG, or
  persist session state on every move. Commit expensive rerouting/rendering once after the gesture.
- Large renders must remain progressive and cancellable. Completed renders restore full geometry,
  labels and hit areas according to the owning domain's crossing presentation policy. Netlist
  AnchorLayered/ELK graphs with complete physical trees use junction dots. Ambiguous or legacy
  geometry uses the bridge presentation. Transient previews may omit decoration.

## Verification and fixture policy

- Run `npm test` for normal changes. Add a focused unit test at the boundary that owns the behavior.
- Runtime module dependencies are parsed recursively by `npm run test:architecture` and the unit suite.
  Imports, reexports, literal dynamic imports and module-relative/rooted Worker entries must resolve
  inside `src/`; opaque requests, cross-layer violations and dependency cycles fail with concrete paths.
- For layout/routing changes, run determinism and fixture invariant tests as well as the focused test.
- For parser, inference, graph, layout, or renderer changes that can affect synthesized designs, run
  `npm run test:mapped-cases`: it runs both the 47 strict mapped cases and the complete 47-design
  proc/coarse/mapped × Bus/Bits matrix (141 inputs, 282 profiles). Keep full graphs, the original
  45000ms per-profile limit, zero hard violations and the no-fallback assertions. A 47/47 result,
  selected cases or one stage cannot replace 282/282. Configure the stage manifest once as described
  in `docs/release_acceptance.md`; missing data is a failed gate, never a skip. The same complete
  matrix is mandatory in `npm run test:release` and its portable acceptance report.
- Use `npm run benchmark` when changing complexity-sensitive graph, layout, routing, or rendering code.
  Treat benchmark changes as evidence, not as a replacement for correctness tests.
- Checked-in mapped fixtures live under `tests/fixtures/mapped/`. Commit only mapped Verilog and its
  durable test harness; keep synthesis logs, reports, JSON, and scratch output in ignored `dc_runs/`.
- The Windows release must remain a self-contained offline package. If release inputs change, run
  `npm run release:windows` and preserve the vendored ELK license in the artifact.

## Error logging and diagnostics

- Every new feature, bug fix, or changed asynchronous use case must include structured failure logging
  and failure-path verification. Follow `docs/SKILLS_AND_RULES.md` section 7; logging is part of acceptance,
  not deferred cleanup. Cover the boundaries touched by the change without rewriting unrelated code.
- Reuse Process Log and the existing bounded diagnostic sanitizer. The owning operation boundary logs
  the original exception through `details.error`, with an operation/code, relevant document/view/job
  context, and source location when available. Preserve stack and cause across Worker boundaries.
  A status message, `console.error`, or message-only rethrow does not satisfy this requirement.
- Log a failure once at its owning boundary; distinguish errors, recoverable warnings/partial results,
  expected empty results, cancellation, and superseded work. Never turn a failure into a success or
  attach an old job's error to the current workspace.
- Keep logging bounded, sanitized and outside pointer/wheel hot paths. Do not log complete source files,
  graph/session snapshots or sensitive data. Logging must not change source models, computation results,
  or error propagation. Log-sink failures must not mask the original failure.
- Relevant tests must verify diagnostic fields, original error/Worker context, scope isolation and
  cancellation/deduplication behavior; verify Log details and JSONL export for changed user workflows.

## Change hygiene

- Keep `src/app/main.js` as the browser composition boundary. New use cases and computation scheduling
  belong in `application/`, domain behavior in `domains/`, DOM controllers in `ui/`, and legacy state
  projections in small purpose-named `app/` adapters. Inject narrow callbacks instead of importing main
  or passing the complete global state into new controllers.
- Do not add new business algorithms or direct job scheduling to main. Its architecture-test line budget
  is a shrinking migration ceiling: extract a complete responsibility before adding entry wiring, lower
  the ceiling after extraction, and do not raise it or compress code to satisfy the check.
- Legacy controllers declare their state/elements/service capabilities alongside their implementation.
  Keep temporary state in its owning controller and mirror writes behind state_commands/bridges;
  new features must use commands or narrow queries rather than expanding the legacy port surface.

- Inspect `git status` before editing and before staging. Existing unrelated changes are user-owned.
- Stage explicit paths. Do not include plans, generated outputs, `dc_runs/`, or release artifacts unless
  the task explicitly changes them.
- Update architecture or design documents only when their contract changes. Keep roadmap detail in the
  appropriate stage plan instead of duplicating it in this file.
- Follow `.ignore` for default text searches. Name the file explicitly to search generated catalogs,
  vendor bundles, frozen research, recorded oracles, or mapped Verilog. Apply the same path exclusions
  manually with tools that do not read `.ignore`, including `git grep`.
- Read UTF-8 text with `Get-Content -Encoding UTF8` on Windows PowerShell 5.1. Keep files UTF-8 without BOM.
- Use `npm run test:brief` for concise unit-test output. It uses the same runner and test suite as `npm test`.
