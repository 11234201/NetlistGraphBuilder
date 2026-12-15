import { INSPECTION_ROW_PAGE_SIZE, INSPECTION_TARGET_PAGE_SIZE } from "./inspection_paging.js";
import { listMatches } from "./list_window.js";

// A row can have the same visible name and still refer to another terminal,
// bit occurrence or Join. Indexes here always refer to the unfiltered source.
export function inspectionRowKey(row, index) {
  if (!row) return null;
  const endpoint = row.netTarget || row.target || row.peerTarget;
  return JSON.stringify([index, row.key, row.direction, row.pin, row.net, row.name, row.bits, row.label,
    row.requestedRange, row.sourceRange, row.sequenceIndex, row.terminalId, row.boundary, row.id,
    row.occurrencePath, row.signalRange, row.endpoint?.nodeId, row.endpoint?.occurrencePath,
    endpoint?.id, endpoint?.name, endpoint?.occurrencePath, endpoint?.terminalId, endpoint?.signalRange,
    row.bitDetails?.length, row.peerTargets?.length, row.peerTargets?.[0], row.peerTargets?.at(-1)]);
}

function targetText(target) {
  if (!target) return "";
  return [target.label, target.id, target.name, target.terminalLabel, target.terminalId,
    target.portKind, target.moduleName, target.occurrencePath?.join("/")].filter(Boolean).join(" ");
}

export function inspectionText(row) {
  const values = [row.pin, row.direction, row.directionLabel, row.net, row.bits, row.from, row.to, row.scope,
    row.boundary, row.portDirection, row.flow, row.status, row.reason, row.peers, targetText(row),
    targetText(row.netTarget), targetText(row.peerTarget), targetText(row.target)];
  for (const targets of [row.netTargets, row.peerTargets, row.immediateTargets]) {
    if (targets) for (const target of targets) values.push(targetText(target));
  }
  if (row.bitDetails) for (const bit of row.bitDetails) values.push(inspectionText(bit));
  return values.join(" ");
}

// A filtered parent can be recycled many times. Keep only the most recent
// match list for each immutable child sequence, not a history of queries.
const lastMatch = new WeakMap();
export function inspectionMatches(items, query) {
  if (!query?.trim()) return null;
  const cached = lastMatch.get(items);
  if (cached?.query === query) return cached.matches;
  const matches = listMatches(items.length, i => inspectionText(items[i]), query);
  lastMatch.set(items, { query, matches });
  return matches;
}

export function childLists(table, index) {
  const { rows, ref, offset = 0 } = table;
  const row = rows[index];
  if (!row) return [];
  const n = index + offset;
  const children = [];
  const label = row.pin || row.label || row.net || table.label;
  const add = (name, items, type) => {
    if (items?.length) children.push({ ref: name, rows: items, label, type, parent: ref, index,
      key: inspectionRowKey(row, index), pageSize: type === "bits" ? INSPECTION_ROW_PAGE_SIZE : INSPECTION_TARGET_PAGE_SIZE });
  };
  if (ref === "traversal") add("traversal:" + n, row.immediateTargets, "targets");
  else if (ref === "bus-mapping") {
    add("bus-nets:" + row.pin, row.netTargets, "nets");
    add("bus-peers:" + row.pin, row.peerTargets, "targets");
  } else if (ref.startsWith("connection-bits:")) {
    add("bit-peers:" + ref.slice("connection-bits:".length) + ":" + n, row.peerTargets, "targets");
  } else {
    add("nets:" + n, row.netTargets, "nets");
    add("peers:" + n, row.peerTargets, row.direction === "output" ? "loads" : "targets");
    add("connection-bits:" + n, row.bitDetails, "bits");
  }
  return children;
}

// Remote group names remain in the original sequence even if filtering or
// viewport recycling has removed the corresponding parent from the DOM.
export function pageChildren(table, page, order) {
  const result = [];
  const start = (page - 1) * INSPECTION_ROW_PAGE_SIZE;
  const end = Math.min(order?.length ?? table.rows.length, start + INSPECTION_ROW_PAGE_SIZE);
  for (let i = start; i < end; i++) {
    for (const child of childLists(table, order ? order[i] : i)) {
      if (child.type === "bits" || child.rows.length > child.pageSize) result.push(child);
    }
  }
  return result;
}
