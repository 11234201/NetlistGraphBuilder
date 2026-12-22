import { aigError } from "./aig_diagnostics.js";
import { readAigCiLevelRows } from "./aig_ci_level_text.js";

// A CI table names the actual BLIF input declaration, never an internal ID,
// display label, mapped name or folded alias that happens to look the same.
export function bindAigCiLevels(imported, file, rows = readAigCiLevelRows(file)) {
  if (imported.format !== "blif")
    throw aigError("CI Level tables require a BLIF design; use the existing Level format for ABC DOT",
      file, { line: 1, column: 1 }, "aig.level-ci-domain");
  const inputs = new Map();
  for (const node of imported.model.nodes) {
    if (node.kind !== "pi") continue;
    for (const ref of node.sourceRefs) {
      if (ref.alias || ref.generatedFor) continue;
      if (!inputs.has(ref.id)) inputs.set(ref.id, node);
      else if (inputs.get(ref.id) !== node) inputs.set(ref.id, null);
    }
  }
  const values = new Map();
  for (const row of rows) {
    const node = inputs.get(row.ci);
    const location = { line: row.line, column: row.column, id: row.ci.slice(0, 150) };
    if (!node) throw aigError(`${node === null ? "Ambiguous" : "Unknown"} source CI '${row.ci.slice(0, 150)}'`, file,
      location, node === null ? "aig.level-ambiguous-point" : "aig.level-unknown-point");
    const previous = values.get(node.id);
    if (previous) throw aigError(`Duplicate CI '${row.ci.slice(0, 150)}' (first specified on line ${previous.data.line})`,
      file, location, "aig.level-duplicate-ci");
    values.set(node.id, { data: { ci: row.ci, newCiLv: row.newCiLv, sourceName: file.name,
      line: row.line, fields: row.fields }, seedColumn: row.levelColumn });
  }
  return values;
}
