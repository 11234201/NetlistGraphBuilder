// Parse only a user's selector, never the text painted on an edge. Escaped
// Verilog identifiers extend to whitespace, so brackets before the space
// belong to the declaration itself.
export function readSignalSelection(text) {
  if (typeof text !== "string") return null;
  const query = text.trim();
  const selection = /\[(-?\d+)(?::(-?\d+))?\]$/.exec(query);
  if (!selection || !selection.index) return null;
  const prefix = query.slice(0, selection.index);
  const escaped = prefix.startsWith("\\") && prefix.trimEnd() !== prefix;
  const root = prefix.trimEnd().slice(Number(escaped));
  const left = Number(selection[1]), right = Number(selection[2] ?? selection[1]);
  return root && Number.isSafeInteger(left) && Number.isSafeInteger(right) && Number.isSafeInteger(Math.abs(left - right) + 1)
    ? { root, left, right, escaped } : null;
}

export function selectedSignalName({ signalId, left, right }) {
  return signalId + (left === right ? `[${left}]` : `[${left}:${right}]`);
}
