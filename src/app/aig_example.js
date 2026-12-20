// Keep this byte-for-byte in sync with the packaged BLIF, including on
// hosts that expose the application assets but do not serve examples/.
export const aigExample = Object.freeze({ name: "aig_structure_demo.blif", text: `# Structure analysis exercise: 6 reconvergence pairs and 3 logic blocks.
# x = a XOR b; q = a XNOR c; y = s ? x : q.
# Each .names table is AND/NOT-compatible; XOR/MUX are built structurally.
.model aig_structure_demo
.inputs a b c s
.outputs x q y
.names a b n10
11 1
.names a b n11
00 1
.names n10 n11 x
00 1
.names a c n20
10 1
.names a c n21
01 1
.names n20 n21 q
00 1
.names s x n30
11 1
.names s q n31
01 1
.names n30 n31 y
00 0
.end
` });

export async function openAigExample({ collection, active, open, addGraphs, request, diagnostics }) {
  const owner = diagnostics.context();
  const view = { focus: { viewMode: "whole" } };
  try {
    if (!active) {
      if (collection.list().length) throw Object.assign(new Error("Recover a saved AIG before adding the example."), { code: "RESTORE_REQUIRED" });
      return await open("aig", aigExample, view, request, () => {});
    }
    const result = await addGraphs([aigExample], request, view);
    if (!request.isCurrent()) return;
    await collection.switchTo(result.added[0].id, request);
  } catch (error) {
    if (request.isCurrent() && error?.name !== "AbortError") diagnostics.failure(error,
      "import", "aig.example.open", { fileName: aigExample.name, recovery: "retained-previous-view" }, "error", owner);
  }
}
