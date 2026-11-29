# Graphviz dot phase oracle

This research tool runs the **same vendored Graphviz 16.1.0 WASM engine** as the AIG product. It does not run the candidate layout. A frozen baseline case supplies the original DOT and semantic model. Consumed artifact hashes, the regenerated DOT, and the vendor manifest are checked before execution. Output directories must be new.

```sh
node tools/research/aig_fast_layout/dot_oracle/run.mjs \
  --baseline-case /path/to/frozen/epfl-adder--abc \
  --output /path/to/new/dot_phase_oracle

node --test tools/research/aig_fast_layout/dot_oracle/test.mjs
```

Each of `phase-1`, `phase-2`, `phase-3`, and `phase-full` has its own Worker and a 20 second budget for each reported operation stage. Failures retain their original exception and scope through the existing Process Log boundary. Each completed stage saves raw Graphviz JSON/DOT plus normalized `nodes.json` with canonical semantic IDs. The full run checks the geometry digest against the frozen production outcome when that baseline completed.

| Graph attribute | Normalized evidence | Limits |
| --- | --- | --- |
| `phase=1` | Real-node `rank` after ranking | No meaningful ordering or placement; normalized output omits them. |
| `phase=2` | Real-node `rank`, `order` after crossing minimization | Positions in raw renderer output are not placement evidence. |
| `phase=3` | Real-node rank/order/position after coordinate assignment | No spline routing; later spline bounds can affect translation. |
| absent (`full`) | Complete production geometry and node positions | Rank/order attributes are not attached by this mode. |

The built-in early exits are in fixed source [`dotinit.c:296`](https://gitlab.com/graphviz/graphviz/-/blob/e41c710710be080ad37af1b51c6e2f8beffa9ee5/lib/dotgen/dotinit.c#L296); `attach_phase_attrs` at line 279 writes `rank` and `order` on real CGraph nodes. The WASM adapter uses `renderFormats(..., ['json', 'dot'], {graphAttributes: {phase}})` without rewriting the original DOT. Each invocation includes preceding phases and both output formats. Its elapsed time is **not isolated phase timing** and must not be subtracted to claim algorithm stage speedups. Internal virtual nodes are not present in these JSON attributes.

## Native diagnostic adapter

`oracle.c` reads real nodes and the internal fast-node list after `gvLayout` and before `gvFreeLayout`. It uses unmodified upstream APIs and data records; no upstream algorithm source is copied here. The native path supplements virtual-node inspection and must be compared against the WASM results before drawing conclusions.

Official source is under `/home/wzh/open_source/graphviz-16.1.0-aig-research/graphviz-16.1.0`. Its parent stores the official release archive, matching published checksum, tag response and source-file hashes. Graphviz tag `16.1.0` points to commit `e41c710710be080ad37af1b51c6e2f8beffa9ee5`; the official `.tar.xz` SHA-256 is `0f661718f3e5268dc3bad0fb53ab646605d26db70f4080799aff1dc2f61783c3`. The source was obtained from the [official source release page](https://graphviz.org/download/source/).

Build only on the Linux workspace, with existing dependencies; the script neither installs packages nor invokes `make install`. The release source uses Autotools, and remains unchanged. Builds use at most four jobs, disable dynamic plugin discovery and font plugins, and use built-in text metrics as the WASM package does. Expat still comes from the native host, which is a recorded configuration difference.

```sh
sh tools/research/aig_fast_layout/dot_oracle/build_native.sh \
  /home/wzh/open_source/graphviz-16.1.0-aig-research/graphviz-16.1.0 \
  /home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e1/dc_runs/dot_oracle_build

node tools/research/aig_fast_layout/dot_oracle/run_native.mjs \
  --binary /path/to/build/dot_phase_oracle --input /path/to/input.dot \
  --phase 2 --output /path/to/new-native-phase-2
node tools/research/aig_fast_layout/dot_oracle/compare_native.mjs \
  /path/to/new-native-phase-2/result.json /path/to/wasm/phase-2/nodes.json
```

The native runner applies a 20 second process timeout and captures input/binary hashes, checking that both remain unchanged during execution. The comparison requires matching input hashes and unique semantic IDs and rejects invalid numbers. Native full-run internal rank/order remain diagnostic. Positions use Graphviz points with upward y; differences are reported without silently aligning coordinates. `fastNodes` may include virtual nodes with no semantic ID, and contains the active internal list, not every original collapsed node. Normalized real nodes remain in `nodes`. **Do not compare real and virtual coordinates in legacy `fastNodes`: postprocessing transforms real CGraph nodes but leaves virtual nodes in their earlier coordinate frame.**

### Proper graph before postprocessing

The optional v2 adapter links `--wrap=dotneato_postprocess` and captures the active proper graph immediately before the unmodified postprocessor runs. It compiles only this adapter against an existing native build; it does not modify Graphviz source or libraries. Phase 2 contains rank/order and dimensions without positions. Phase 3 contains all real and virtual positions in one common, untranslated frame. The ordinary `nodes` field is still captured after postprocessing, so the existing WASM comparison remains applicable.

```sh
sh tools/research/aig_fast_layout/dot_oracle/build_proper_oracle.sh \
  /path/to/graphviz-16.1.0 /path/to/existing-native-build /path/to/new-adapter-build
node tools/research/aig_fast_layout/dot_oracle/run_native.mjs \
  --binary /path/to/new-adapter-build/dot_proper_oracle --input /path/to/input.dot \
  --phase 3 --output /path/to/new-proper-phase-3
node tools/research/aig_fast_layout/dot_oracle/audit_proper.mjs \
  /path/to/new-proper-phase-3/result.json /path/to/new-audit.json
node --test tests/unit/aig_dot_proper_oracle.test.js
```

The snapshot records proper segments, original-edge ownership, rank membership, widths and weight classes. Snapshot-local indexes are not cross-phase identities; the audit resolves unmerged original chains explicitly. `audit_proper.mjs` verifies current input/binary hashes and independently reconstructs adjacent-rank separation constraints and the slack-pair objective from `position.c`. The auxiliary graph has already been removed at this capture point: reconstructed values are **not raw auxiliary records, solver optimality certificates, or native performance evidence**. Cluster/label/nonadjacent cases are marked outside this reconstruction's scope. Fixed capture and audit budgets fail explicitly.

Graphviz serializes node positions and dimensions with **five significant digits**, not a fixed number of decimal places: [`output.c:302–307`](https://gitlab.com/graphviz/graphviz/-/blob/e41c710710be080ad37af1b51c6e2f8beffa9ee5/lib/common/output.c#L302). The `json` renderer invokes `xdot` in `gvrender_core_json.c:62`, whose renderer calls `attach_attrs_and_arrows` in `gvrender_core_dot.c:418`. Consequently, native `21937.31099341056` can legitimately serialize to `21937`. Comparison v2 uses a separate rounding interval for each reference coordinate and dimension, including asymmetric intervals at powers of ten (`10000` spans `9999.95` to `10000.5`). It fails on rank/order differences or any value outside its interval. Arithmetic allowance is `4 × Number.EPSILON × magnitude`; zero is exact. Inclusive interval boundaries do not resolve printf tie-breaking. This establishes compatibility with serialization, not equality of internal doubles or visual quality.

New WASM captures retain the original `pos`, `width`, and `height` literals under each node's `serialized` field. Existing captures retain the same numeric centers and can be compared without rerunning layout; the report counts those legacy records explicitly. The original fixed-tolerance comparison and its failures must remain as evidence. Write v2 comparison output to a new file rather than refreshing the earlier result.

The separate Graphviz source and linked libraries carry [EPL-2.0](https://graphviz.org/license/); retain their notices and source availability if distributing a derived binary. This directory's original adapters do not alter the product, its vendored package, or its license files. Build artifacts, phase outputs and logs belong in ignored remote `dc_runs/`.
