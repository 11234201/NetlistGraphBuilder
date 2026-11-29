# Graphviz dot AIG reference assets — 2026-11-29

[Baseline report](../../../experiments/baseline.md) · [Corpus](../../../../tests/fixtures/aig/epfl/README.md)

Frozen for later use. The archive below is stored on `mfs-remote`, excluded from
Git; its exact path, size and SHA-256 are recorded in the
[archive inventory](../aig_fast_layout_2026_11_29/freeze_archives.json).

- `builtin_summary.json`: 24/24 successful built-in case/view attempts.
- `epfl_summary.json`: 15 successful / 3 timed-out EPFL case/view attempts.
- `builtin_preview.png`: selected small reference diagrams.
- `epfl_preview.png`: selected full-graph overviews, including explicit failures.
- `epfl_detail_preview.png`: 700×500-coordinate windows near the diagram centre;
  these are view windows of the original SVG, not relayouts or focused queries.
- `visual_reference_v1.tar.gz`: 4,274,505 bytes. Extract and open
  `visual_reference_v1/gallery.html` for all 42 attempts and 39 full SVGs.
  Includes outcomes, manifests, failure logs, EPFL license and hash inventories.
  Expands to approximately 55 MB; large raw geometry remains remote.

Archive SHA-256:
`c87945948fcf18c54a7e46959fe7bbad957ef20d442628afd8c5e361dc1b52eb`.

Capture reproducibility uses exact geometry hashes. Future provider acceptance
uses equivalent visual style and quality, allowing coordinates/routes to differ.
Timings measure Graphviz rendering plus JSON decoding. These assets do not claim
an improved backend exists, or that all curve crossings/obstacles were validated.
