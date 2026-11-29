// Offline phase evidence only. Reference coordinates are never passed to the
// candidate backend; this tool diagnoses where the two outputs diverge.
import { readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import { createProcessLog } from "../../../src/app/processLog.js";
import { hashJson } from "../aig_dot_baseline/validation.mjs";

try {
  const [baselineArgument, candidateArgument, outputArgument] = process.argv.slice(2);
  if (!baselineArgument || !candidateArgument || !outputArgument) throw new Error("Expected BASELINE_CASE CANDIDATE_CASE OUTPUT_JSON");
  const baselineDirectory = resolve(baselineArgument), candidateDirectory = resolve(candidateArgument);
  const json = async (directory, name) => JSON.parse(await readFile(join(directory, name), "utf8"));
  const model = await json(baselineDirectory, "model.json");
  const baseline = await json(baselineDirectory, "geometry.json");
  const candidate = await json(candidateDirectory, "geometry.json");
  assert.deepEqual(baseline.nodes.map(node => node.id).sort(), candidate.nodes.map(node => node.id).sort());
  function ranks(geometry) {
    // Graphviz emits common centres for nodes of the same occupied rank.
    const ordered = [...geometry.nodes].sort((a,b) => b.center.y-a.center.y || a.id.localeCompare(b.id));
    const byId = new Map(); let rank = -1, y = Infinity;
    for (const node of ordered) {
      if (Math.abs(node.center.y-y) > 0.001) { rank++; y = node.center.y; }
      byId.set(node.id, rank);
    }
    const spans = model.edges.map(edge => byId.get(edge.target)-byId.get(edge.source));
    assert.ok(spans.every(span => span > 0));
    return { byId, occupiedRanks: rank+1, totalOccupiedRankSpan: spans.reduce((a,b)=>a+b,0),
      impliedDummyCount: spans.reduce((sum,span)=>sum+span-1,0), maxSpan: Math.max(...spans) };
  }
  const left = ranks(baseline), right = ranks(candidate);
  const moved = [...left.byId].filter(([id,rank]) => right.byId.get(id)!==rank)
    .map(([id,rank]) => ({ id, graphvizRank: rank, candidateRank: right.byId.get(id) }));
  const summarize = ({byId,...rest}) => rest;
  const result = { schema: "aig-output-rank-audit.v1", baselineDirectory, candidateDirectory,
    baselineGeometrySha256: hashJson(baseline), candidateGeometrySha256: hashJson(candidate),
    graphviz: summarize(left), candidate: summarize(right), differentRankNodes: moved.length,
    examples: moved.slice(0,24), limitations: ["Ranks inferred from occupied output rows; empty ranks cannot be reconstructed.",
      "Read-only diagnosis; reference node orders and coordinates do not enter candidate layout."] };
  await writeFile(resolve(outputArgument), JSON.stringify(result,null,2)+"\n", {flag:"wx"});
  process.stdout.write(JSON.stringify(result)+"\n");
} catch(error) {
  const log = createProcessLog({capacity:10});
  log.append({level:"error",phase:"layout",message:"AIG reference phase audit failed",details:{operation:"aig-reference-audit",code:"AIG_REFERENCE_AUDIT_FAILED",error}});
  process.stderr.write(log.toJsonLines()+"\n"); process.exitCode=1;
}
