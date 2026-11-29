# AIG layered curve experiment

An independent, offline research backend returning the existing `curve-geometry.v1` contract. It is not wired into the product provider registry. Production AIG remains Graphviz; Simple is untouched.

`layoutMeasuredDag(input, options)` accepts canonical nodes, edges and node-centred shape/text measurements. `createMeasuredDag(model, referenceGeometry)` strips reference placement/routes. This first experiment uses frozen Graphviz **measurements**: its timings exclude font/shape measurement and are **not end-to-end speedups**. The layout module neither calls Graphviz nor reads its coordinates or routes.

## Algorithm and scope

- DAG ranks; Standard preserves logic-level peers and a final output row. Logic View permits local input/output rows.
- Default `orderingPolicy=dot`: an independent bounded implementation guided by Graphviz 16.1.0 `mincross.c` (source/sink initial traversals, span-weighted median, bidirectional sweeps, adjacent transpose, best-state retention). The old mean/median prototype remains an ablation. Each proper edge segment has unit crossing penalty; dot virtual-edge merging is not reproduced.
- The original coordinate default uses fixed-count neighbor alignment, isotonic separation and whole-rank translations. E2 adds explicit `coordinatePolicy=dot-ns`: actual auxiliary separation/slack-pair constraints, integer feasible tight trees, cut-value pivots, incremental tree metadata and zero-cut LR balancing. It implements the unmerged DAG coordinate subset, not rank network simplex or all of dot.
- Reserved dummy columns for long edges; cubic transitions through free layer gaps. Safe, nonparallel adjacent-rank edges use shape-clipped direct lines, independently checked with their arrows against a shared node index. Blocked candidates retain corridor routes. This is not a general funnel/spline router.
- Explicit dummy/rank/overall work budgets fail with structured diagnostics. Dot ordering has a separate 30M search budget: it restores its best complete order and records a warning at this budget, retaining room within the unchanged 50M overall limit for geometry. Long edges still expand per layer; sparse compaction is not implemented.

Primary reference: Graphviz 16.1.0, commit `e41c710710be080ad37af1b51c6e2f8beffa9ee5`. The official source archive was checksum-verified. E2 implements source traversal/local median swaps/three-pass stopping (`dot-source`), corridor short paths (`visible-taut`) and source-based whole-path cubic fitting (`dot-spline`). E3 adds original-DAG rank network simplex with TB balance (`logicRankPolicy=dot-ns`), source auxiliary traversal, continuous rank/gap corridors and shared endpoint fans (`dot-corridor`). Center-fitted cubics are clipped to actual incident shapes, then arrow trimming can walk back over short terminal cubics; the retained curves and new arrow receive the complete final certificates. Merged virtual chains, full upstream box adjustment/recover_slack, clusters, flat edges and general ports remain outside the subset. Earlier ELK research is background only. The standalone JS spline fitter is adapted from `route.c` and retains the AT&T copyright, EPL-2.0 notice and vendored license reference. See [source research](../../../docs/research/open-source-landscape.md) and the [current E3 report](../../../docs/experiments/aig_fast_layout_e3.md).

On 2026-11-29 the user preliminarily accepted the E3 `dot-box` visuals and authorized performance work. Its 42 complete hard-clean cases, including Standard 128-bit adder and all nine EPFL cases in both views, are now the frozen P1 geometry baseline. This acceptance preserves the historical crossing and curve-style differences documented in the E3 report; it does not establish production replacement or end-to-end performance acceptance. Source-box neighbor corridors (`dotCorridorCellPolicy='source-box'`) and aligned virtual-chain sections (`dotSplineStraightPolicy='aligned'`) remain separate, default-off API ablations. Defaults remain `partition / whole / 64` segments. Their own unit tests do not confer the accepted matrix's evidence on those configurations.

Visual review found that translating a compressed endpoint fan could reverse otherwise rightward rays and exclude a legal vertical connection. Endpoint fans now use one positive scale about the fixed node center, preserving direction and sibling order on both source and target sides. The E3 report preserves the actual ctrl paths, before/after images and regression evidence; the earlier matrix remains a separate frozen checkpoint.

The explicit `--dot-corridor-endpoint-policy dot-box` experiment replaces shared endpoint fan slots with per-edge free center-port half boxes. This follows `shapes.c`'s unconstrained `Center`, `splines.c`'s `beginpath/endpath`, and `dotsplines.c`'s `maximal_bbox/neighbor/pathscross`. Real and virtual neighbors reserve different spacing; crossed virtual neighbors may be skipped within two ranks and a fixed scan limit. Cubics are fitted through the centers, clipped on the true measured shape boundary, and checked again with their arrows. Intermediate cells still use the selected cell policy and linear inter-rank walls: this is not the complete upstream rectangle-chain or `recover_slack` implementation. Endpoint boxes permit overlapping lanes, so their certificate does not promise fewer edge crossings. Default `center-clip` remains available as the frozen fan-slot comparison; `serialized` and `center-fan` are also explicit CLI policies. `source-box` is a separate API cell policy, not an endpoint-policy alias.

## Reproduce on the Linux research server

First capture immutable reference cases with [the baseline tool](../aig_dot_baseline/README.md). Run from the repository root, using a new output directory each time:

```sh
node tools/research/aig_fast_layout/run.mjs \
  --baseline /absolute/path/builtin_baseline \
  --baseline /absolute/path/epfl_baseline \
  --output dc_runs/candidate_v1 --repeats 5

node tools/research/aig_fast_layout/run.mjs \
  --baseline /absolute/path/epfl_baseline \
  --output dc_runs/adder_recheck --case epfl-adder --view abc \
  --remeasure-reference --repeats 5

node tools/research/aig_fast_layout/run.mjs \
  --baseline /absolute/path/builtin_baseline \
  --baseline /absolute/path/epfl_baseline \
  --output dc_runs/e3_quality --work-profile quality --repeats 1 \
  --ordering-policy dot-source --coordinate-policy dot-ns \
  --logic-rank-policy dot-ns --dot-coordinate-traversal source \
  --routing-policy dot-corridor --portal-policy rank-plane
```

`--work-profile bounded` is the unchanged 50M screen. `quality` explicitly permits 2B total work, 240M ordering, 1B coordinate search, 100M per routing subsystem and 180s per Worker phase; it preserves the 2N pivot limit and geometry tolerances. Offline evaluation capacity is increased separately. Profiles and source hashes are recorded in the manifest. More work capacity is a convergence diagnostic, not a speed improvement. No current E3 mixed single-warm timing is an accepted paired performance result.

Use `--ordering-policy prototype`, `--transpose-passes 0`, `--logic-rank-policy input-only`, `--attachment-policy fixed`, `--coordinate-policy isotonic`, or `--routing-policy corridor` for isolated ablations. `--endpoint-clearance 0` reproduces the old serialization boundary. `--sweeps 0` disables ordering refinement. In dot policy, the `sweeps` value bounds final refinement; the two initial seeds each use at most `min(4,sweeps)` additional sweeps. Reference timeouts remain failures in the reference denominator; if another view completed, only its isolated node measurements may supply the candidate. No fabricated timeout duration is used to compute a speedup.

Each case preserves measured input, geometry, production Scene SVG, quality, phase timings, repeat/permutation checks and original exceptions in Process Log JSONL. Optional reference remeasurement retains the frozen DOT and checks output identity after the timed render/JSON boundary. The gallery links full SVGs; rendering those is separate from layout timing.

`evaluateCurveQuality` is provider-neutral approximate screening with explicit cubic tolerance and fixed budgets. It reports node/curve/arrow collisions, curve crossings, overlaps and work. Incomplete evaluation cannot report zero violations. Numeric screening is necessary but not sufficient for equal visual quality. `screenComparison` never marks a candidate an accepted product replacement.

Tests run on `mfs-remote`:

```sh
node --test tests/unit/aig_fast_*.test.js tests/unit/aig_curve_quality.test.js
npm test
```

`render_comparison.py` uses the existing CairoSVG/Pillow environment to create a bounded overview plus a same-node crop. No layout recomputation or image editing occurs.

`--previous-directory <experiment>` adds the previous candidate as a third panel; `--detail-only` preserves one common node and one common drawing-unit scale across all panels.

## Geometry-preserving performance comparison

P1 retains the accepted options, all search decisions and work accounting. It reuses source-order neighbor caches and DFS stacks, and stores source network-simplex tree adjacency in fixed-capacity directional arrays. The canonical traversal and production providers retain their existing behavior. Complete frozen geometry, every layout statistic, and reversed raw input order are checked separately from timing.

```sh
node tools/research/aig_fast_layout/performance.mjs \
  --baseline /absolute/path/full_quality_dot_box_v1 \
  --baseline-module-dir /absolute/path/frozen/tools/research/aig_fast_layout \
  --candidate-module-dir /absolute/path/current/tools/research/aig_fast_layout \
  --output dc_runs/p1_paired --repeats 3 --warmups 1 --timeout-ms 180000
```

This runs both implementations serially in alternating AB/BA order, with separate persistent Workers and an excluded warmup per implementation and case. Use `--case epfl-adder --view standard` for the main adder; omit selectors for all 42 cases. Each timed sample must reproduce the accepted geometry and preserve its input. Frozen artifact hashes, source fingerprints, effective options, phase timings, raw samples and original Worker errors are retained. Module files must remain unchanged for the entire run. `--isolation sample` gives each sample a fresh Worker with its own excluded warmup.

Only `layoutMeasuredDag` is timed; node/font measurement and output verification are excluded for both versions. These are comparable layout timings, not end-to-end product timings. Worker RSS and process resource usage are shared process-wide; memory snapshots do not establish a per-version peak-memory improvement. Performance runs must be serialized with other task-owned heavy work. The independent production Graphviz comparison has a different render/JSON timing boundary and must be reported separately.

## Curve appearance experiments

The user rejected the remaining repeated S bends. D5's good adder crossing/length numbers do **not** establish visual acceptance. `--routing-policy visible-all` is a preserved failed ablation: it straightens unobstructed long edges, but can bypass the layer ordering and sharply increase crossings on other cases. It is not the default.

`--routing-policy smooth` tries at most four single-quadratic candidates with control-hull obstacle checks. `--portal-policy row-slab` protects each entire intermediate row; `rank-plane` only preserves order at its center. Both remain ablations: their adder experiments changed too few edges to resolve the user's complaint. They do not implement Graphviz's corridor shortest path.

The subsequent `taut` experiment follows the corridor → short polyline → necessary-corner smoothing structure. Its row lanes are independent of the `smooth` portal switch. `--taut-corner-radius 0` retains the polyline as a rounding ablation. All candidates must pass the existing geometry checks; numerical screening and actual images decide whether an experiment is retained. Production still uses Graphviz.

## E2 source-based coordinate and spline checkpoint

```sh
node tools/research/aig_fast_layout/run.mjs \
  --baseline /absolute/path/epfl_baseline \
  --output dc_runs/adder_e2_reproduce --case epfl-adder --view abc \
  --ordering-policy dot-source --coordinate-policy dot-ns \
  --routing-policy dot-spline --portal-policy rank-plane \
  --remeasure-reference --repeats 5
```

For the complete 42-case matrix add the builtin baseline and omit `--case`/`--view`. Use a fresh output directory. Defaults remain unchanged. Source ordering derives Logic/Standard iterations from the production mclimit unless `--sweeps` is explicit; its transpose stops on no strict improvement and the work budget, rather than `transposePasses`.

The new spline fitter follows `pathplan/route.c` chord parameters, least-squares handles, handle shrinking and deterministic recursive splitting. It only consumes the candidate's own short polyline. Complete curve, arrow, shape and portal certificates precede publication; rejected or exhausted candidates retain the preceding route. Source/target shapes participate in obstacle checks. Ranking-plane order alone does **not** prove that crossings cannot increase between ranks.

The final adder Logic images have dot-like organization and continuous curves: 642 crossings versus dot 643, five genuinely curved edges, no observed hard violations, and no repeated turn-sign changes. Other graphs still regress, including ctrl/router/priority Logic and reconvergent Logic; five large-case evaluations are incomplete. This is an adder visual checkpoint, not a generally accepted replacement. The full matrix, paired performance boundary and images are in the [E2 report](../../../docs/experiments/aig_fast_layout_e2.md). Candidate timings still exclude independent font measurement.

`curve_style.mjs` independently diagnoses appearance at an explicit flattening tolerance:

```sh
node tools/research/aig_fast_layout/curve_style.mjs \
  --left /absolute/reference/geometry.json \
  --right /absolute/candidate/geometry.json \
  --output dc_runs/new_curve_style.json
```

It reports nonstraight flattened paths, cumulative absolute turning, turn-sign changes, horizontal direction changes and length/chord ratios, including each edge and the worst differences. These are approximate explanatory measurements, not analytic curvature roots or an acceptance gate. Invalid geometry and exhausted budgets fail explicitly; output creation is exclusive and errors retain original context in Process Log JSONL. The existing independent collision/crossing evaluation remains authoritative for its stated screening scope.
