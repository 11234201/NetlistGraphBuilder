# Frozen-visual provider API comparison

This research harness compares all nine EPFL cases in Standard and Logic views,
from an immutable, already parsed AIG model to complete `curve-geometry.v1`.
The production provider and the accepted P1 layout algorithms are unchanged.

The candidate currently has a measurement dependency that the layout-only P1
experiment excluded. Its accepted relative shape and label coordinates came
from complete Graphviz output. Graphviz's `pos` uses five significant digits,
while drawing primitives have different serialization precision. Consequently,
these relative measurements retain offsets depending on the original layout.
A node-only render changed 17 of the 18 accepted measured inputs (up to 5.08
drawing units), despite equal widths, heights and ellipse radii. It cannot
silently replace the accepted inputs or be corrected using frozen offsets.

This benchmark therefore measures the **current hybrid dependency in full**:

- Candidate: project the original measurement view, run production Graphviz,
  parse and convert the complete output, extract node-relative measurements,
  then run the frozen P1 layout and routing.
- Dot: project the selected view, run production Graphviz, parse and convert
  its complete output to the same geometry contract.

Both clocks include request projection, label mapping, rendering, parsing and
geometry conversion. Candidate acquisition, extraction and core times are
also reported separately. No previously measured data, geometry, correction
table or result cache enters a timed invocation. This is an honest comparison
of the current model-to-geometry API, not a claim that the candidate is an
independent font/shape provider or that full-dot acquisition is inherently
necessary for a future implementation.

For the three originally timed-out Standard cases (adder, bar, priority), the
accepted measurement source is the completed Logic view. The other cases use
their own view. These choices come from recorded provenance; they are not
selected according to this benchmark's speed. The stale `performanceScope`
inside the frozen measured-core input describes the old layout-only boundary;
the enclosing API manifest and sample clocks explicitly supersede that scope.

## Execution

Use a new output directory on the Linux workspace. The candidate directory
must match all 48 files in the measured P1 source fingerprint. The original
baseline's three 20-second timeouts are preserved; explicit full references
allow a new diagnostic run with a common 180-second deadline per whole API.

```sh
node tools/research/aig_provider_performance/run.mjs \
  --accepted /absolute/path/full_quality_dot_box_v1 \
  --dot-baseline /absolute/path/epfl_baseline \
  --candidate-module-dir /absolute/path/frozen_p1/tools/research/aig_fast_layout \
  --candidate-freeze-manifest /absolute/path/p1_paired_v1/manifest.json \
  --output dc_runs/provider_api_v1 \
  --reference-override epfl-adder--standard=/absolute/path/adder_standard_extended_full \
  --reference-override epfl-bar--standard=/absolute/path/bar_standard_extended_full \
  --reference-override epfl-priority--standard=/absolute/path/priority_standard_extended_full
```

Defaults are all 18 case/views, one excluded warmup per engine and three
measured pairs in serial AB/BA/AB order. `--case`, `--view`, `--warmups`,
`--repeats`, and `--timeout-ms` can select an explicit diagnostic. Each case
gets a new Worker with two separately initialized WASM instances and separate
font caches. Imports, initialization, input cloning, verification and file IO
are excluded symmetrically; initialization times are recorded. This is a warm
provider API benchmark, not BLIF parsing, browser first paint or interaction.

Every invocation must preserve source inputs and reproduce its complete frozen
geometry. Candidate fresh measurements and **all** layout statistics must also
match. The Worker receives only source inputs, options and expected hashes;
reference geometry is used only by the coordinator for provenance validation.
Original errors, causes and stacks cross the Worker boundary into Process Log.
One watchdog covers the entire API, without restarting between acquisition and
layout. Failed/timeout cases and partial samples remain in the denominator and
must not receive successful speed ratios. Source and consumed artifact hashes
are rechecked after the run.

RSS and the JS heap are shared within each Worker/process; these snapshots do
not measure independent provider memory peaks. Run formal timings serially
after this task's other heavy verification work has completed.
