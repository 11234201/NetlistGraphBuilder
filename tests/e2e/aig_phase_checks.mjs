import assert from "node:assert/strict";
import { readAigArchive } from "./aig_archive.mjs";

// The n2 driver also owns the inverted n3 alias in the mapped example.
export const mappedDriverId = "n3";

// Both the paired page and direct UI must agree on the actual use of the
// mapped signal. The positive and complemented drivers share one node.
export async function assertAigPhase(page, signalId, usage) {
  const selectedId = usage === "output" ? "po0" : mappedDriverId;
  const name = signalId === "n3" ? "demo/neither" : "demo/either";
  const inverted = signalId === "n2";
  const header = page.locator(`[data-aig-inspected-id="${selectedId}"]`);
  await header.filter({hasText:name}).waitFor({state:"attached"});
  const fields = await header.evaluate(element => Object.fromEntries(
    [...element.querySelectorAll("dt")].map(dt => [dt.textContent, dt.nextElementSibling.textContent])));
  assert.equal(fields["BLIF signal"], signalId);
  assert.equal(fields["Use"], usage === "output" ? "Output port" : "Driver");
  assert.equal(fields["Mapping polarity"], inverted ? "Inverted" : "Positive");
  const saved = await readAigArchive(page);
  assert.ok(saved.graphId);
  assert.equal(saved.selectedId, selectedId);
  const mapping = saved.panels.inspector.mapping;
  assert.deepEqual([mapping.signalId, mapping.name, mapping.nodeId, mapping.inverted, mapping.usage],
    [signalId, name, selectedId, inverted, usage]);
  return { graphId:saved.graphId, selectedId, mapping };
}
