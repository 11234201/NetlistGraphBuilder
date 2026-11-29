# Graphviz dot AIG visual baseline

This research harness captures the **current production** AIG projection,
vendored Viz.js / Graphviz WASM, curve adapter, AIG Scene and standalone SVG
export. It does not change the provider, tune Graphviz or use a system `dot`.

Run on `mfs-remote` in an isolated project snapshot:

```sh
node tools/research/aig_dot_baseline/run.mjs --output dc_runs/aig_dot_baseline/run_001
node --test tests/unit/aig_dot_baseline.test.js
```

The output directory must not exist. Its parent may exist. Existing oracles
are never overwritten. The default output is a timestamped ignored `dc_runs`
directory. Optional selectors are `--case shared-blif`, `--view standard` or
`--view abc`, `--size 80` (2–250), and `--repeats 3` (1–20 warm measurements).

`--corpus /path/to/corpus.json` replaces the built-in corpus with explicit
external inputs. Its schema is `{ "cases": [{ "id": "adder128", "path":
"adder128.blif", "format": "blif", "source": { "origin": "..." } }] }`.
Paths (including optional `levelPath`) resolve against the manifest directory.
IDs must be unique safe lowercase identifiers. Missing inputs fail their case;
they are not skipped. The original corpus hash and source metadata are recorded.

The nine pinned original EPFL BLIFs are available offline in the repository:

```sh
node --test tests/unit/aig_epfl_corpus.test.js
node tools/research/aig_dot_baseline/run.mjs --corpus tests/fixtures/aig/epfl/manifest.json --output dc_runs/aig_dot_baseline/epfl_run_001
```

This adds 18 case/view captures, including the 128-bit adder. Its inputs are
`a[0..127]`, `b[0..127]`; its 129 output bits are `f[0..127]` plus `cOut`.
The corpus test checks upstream SHA-256 and Git blob identities, imports every
fixture, and evaluates the adder against independent BigInt addition on boundary,
carry-chain and fixed-seed vectors. These sampled checks are not a formal proof.

## Corpus and exact capture

The default corpus has 12 inputs × 2 views = **24 cases**:

- ABC shared-cone DOT and its BLIF counterpart;
- the structure demo, mapped names, escaped labels, duplicate AND identities;
- mapped names with the production `.level` attachment;
- a deterministic middle-AND Focused query (one level each direction), with
  the resolved root and display boundaries saved in the request;
- wide, chain, reconvergent and high-fanout synthetic families, using the same
  size-80 topology as the existing `tools/benchmark-aig.mjs`. `size` counts
  construction steps, not total nodes; unused declared PI are retained.

Each `${caseId}--${viewStyle}` directory contains source text (plus optional
level text), normalized model, semantic identity projection, exact DOT request,
request policies, first raw Graphviz JSON, complete curve geometry, production
`scene.svg`, and results. The per-case outcome and bounded `failure.jsonl` retain
failures. The top-level manifest records all runtime/tool/vendor file SHA-256s,
Git state if available, vendor license/version metadata, machine, Node, locale
and policies. `artifacts.sha256.json` fingerprints every captured artifact.

## Timing, validity and failure semantics

Cases execute serially, each in its own Worker. **Every phase has a 20-second
deadline**, and each Graphviz call starts a new phase/deadline. One initial
layout plus three warm calls are not squeezed into a single 20-second budget.
The reversed node/edge-array oracle is timed separately, outside warm samples.
The worker is terminated before the next case starts. A failure returns a failed
case and a non-zero final exit code; it is never silently excluded from results.

Times separate WASM initialization, import+analysis, query, DOT projection,
Graphviz plus JSON decoding (the same API sequence as the production Worker),
geometry conversion, lazy Scene creation and Scene serialization/SVG
export. Warm medians and all raw samples are retained. With only three repeats,
P95 equals the largest sample and is **not** a credible production tail estimate.
Node Scene export does not measure browser DOM insertion or first paint.
RSS is whole-process memory; the recorded process-lifetime maximum includes
earlier workers and must not be called an isolated case's peak.

Checks cover node/edge identity, endpoints, labels, visible curve and arrow
presence, BT flow, Standard rank groups, Scene polarity/slot/hit-area retention,
repeat geometry and reversed-array determinism. The shared DOT/BLIF pair must
produce the same semantic and geometry hashes. Node bounding-box overlap is a
conservative screening metric. Curve crossings and curve–node collisions are
explicitly `null`: this initial capture does not pretend to be a full visual
quality evaluator. Inspect `gallery.html` and full-size SVGs for readability.
Vendor files must match their pinned checksums and the running engine version
must match the manifest. Engine warnings are saved in bounded per-case records.

Worker exceptions use the production bounded serializer; the owning parent
case records one Process Log event with operation/code, case/view/job scope and
original error stack/cause. Cancellation emits no error. Log-sink failure cannot
replace the original failure. Tests exercise these paths and corrupt geometry
and polarity deliberately to ensure invalid evidence cannot pass.

The target for the future provider is **equivalent visual style and layout
quality, allowing different coordinates and paths**. The exact geometry hashes
test baseline reproducibility, not coordinate equality for a future algorithm.
