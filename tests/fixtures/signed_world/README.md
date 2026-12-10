# Signed world regression inputs

These are source fixtures, not saved layout oracles. Use the active product provider
from `src/layout/providerDefaults.js`; record explicit ELK runs separately.

`free_canvas.v` supplies two independent components, vector slices with long wire
labels, and an occurrence hierarchy. The coordinate test matrix is:

| Case | Committed node position / translation | Expected behavior after the signed cutover |
| --- | --- | --- |
| Origin | `(0,0)` | No minimum-position clamp |
| Left / up | `(-24,20)` / `(20,-24)` | Same snapping and routing rules as positive positions |
| All negative | Translate all geometry and overrides by `(-1000,-1000)` | Inverse translation gives the same geometry and validation summary |
| Mixed | `(-240,-180)` and a positive independent component | Editing one component does not translate the other |
| Far sparse | Whole-graph translations by `(1000000,1000000)` and `(-1000000,-1000000)` | Fit scale, index count and backing-buffer size depend on span, not distance from the origin |
| Labels / hierarchy | Move vector labels, pins and hierarchy frames across the origin | Entire painted geometry is inside Scene/export bounds |

Test empty, single-node, wide and tall scenes alongside these sources. The S0
baseline deliberately retains the old clamp/rebase behavior; the new expectations
become runtime gates in their owning implementation stages, without disabling
old routing invariants.

Archive cases are generated at the codec boundary from the versioned shapes in
the existing Session/Golden tests: Session v1/v2 and Golden v1–v5, each with
`topPadding` 0/160/800, missing policy and missing padding. Include missing,
valid and invalid `viewportFrame`, old projection metadata, partial geometry and
diagnostic fields. Never modify a user's saved archive to create a fixture.
