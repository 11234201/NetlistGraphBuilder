# Fixed EPFL AIG layout corpus

These nine original BLIF files are copied byte-for-byte from
[lsils/benchmarks](https://github.com/lsils/benchmarks/tree/82d8cc6910419298e713a46644ed59fd3df53038),
commit `82d8cc6910419298e713a46644ed59fd3df53038`, under the included MIT
[LICENSE](LICENSE). `manifest.json` records original URLs, Git blob identities,
SHA-256 values and input/output counts. No optimization or ABC conversion was
performed: each original `.names` has at most two inputs.

Cases cover control (`ctrl`, `i2c`), conversion (`int2float`), routing (`router`),
coding (`cavlc`, `priority`), decoding (`dec`), a **128-bit adder** (`adder`,
256 inputs / 129 outputs / 1020 ANDs), and a barrel shifter (`bar`). The adder
normalizes to 1405 displayed nodes / 2169 logical edges; PI/PO are included in
the node count. The official AIG counterpart matches an existing remote
mockturtle copy byte-for-byte; this does not identify an unverified older chat's
input file.

Offline capture from the repository root:

```sh
node tools/research/aig_dot_baseline/run.mjs \
  --corpus tests/fixtures/aig/epfl/manifest.json \
  --output dc_runs/epfl_baseline
```

The output directory must be new. Both Standard and Logic View are captured.
Timeouts remain failed baseline cases; do not reduce the graph, change the view
or raise the time limit to turn them into passes. Full raw JSON and performance
logs stay in ignored remote `dc_runs`; the reviewed compact gallery and report
are linked from [the baseline report](../../../../docs/experiments/baseline.md).

The optional network preparation script and retrieval history are documented
in [the dataset survey](../../../../docs/research/dataset-survey.md). Network
access and ABC are not required to run these checked-in BLIF fixtures.
