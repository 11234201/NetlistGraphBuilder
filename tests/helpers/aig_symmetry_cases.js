// Every branch reaches the same output. The returned source gates can be
// rendered as BLIF tables or as ABC DOT edges directed from user to driver.
export function sharedAigCase(kind, width, depth = 1) {
  if (kind === "mixed" && width < 16) throw new Error("Mixed cycles require at least 16 drivers");
  if (!Number.isSafeInteger(Math.log2(width)) || width < 4 || (kind === "square" && depth !== 1)) {
    throw new Error("Use a power-of-two width >= 4 and one layer for square");
  }
  const gates = [];
  const add = (left, right) => {
    const id = "v" + gates.length;
    gates.push({ id, left, right, phase: "11" });
    return id;
  };
  let layer = Array.from({ length: width }, () => add("a", "b"));
  for (let d = 0; d < depth; d++) {
    const pair = (i, j) => add(layer[i], layer[j]);
    const stride = 1 << (d % Math.log2(width));
    if (kind === "square") {
      // One AND per edge of a complete balanced bipartite graph.
      const half = width / 2;
      layer = Array.from({ length: half * half }, (_, i) => pair(Math.floor(i / half), half + i % half));
    } else {
      layer = layer.map((_, i) => {
        switch (kind) {
          case "blocks": return pair(i & ~1, i | 1);
          case "cross": return pair(i, i ^ stride);
          case "ring": return pair(i, (i + 1) % width);
          case "stride": return pair(i, (i + stride) % width);
          // Two short rings followed by three rings twice as long. With
          // width 64 every driver has two users and no pair is a twin.
          case "mixed": {
            const length = i < width / 4 ? width / 8 : width / 4;
            return pair(i, i - i % length + (i + 1) % length);
          }
          // The first four drivers belong to an eight-cycle, all others
          // to four-cycles. Their degrees and unfolded shapes still agree.
          case "split": return pair(i, i < 4 ? (i + 1) % 4 : i ^ 1);
          default: throw new Error("Unknown shared AIG case " + kind);
        }
      });
    }
  }
  while (layer.length > 1) layer = Array.from({ length: layer.length / 2 }, (_, i) => add(layer[i * 2], layer[i * 2 + 1]));
  return { gates, root: layer[0] };
}

export function sharedBlif({ gates, root }, order = "forward") {
  const rows = gates.map(({ id, left, right, phase }) => ".names " + left + " " + right + " " + id + "\n" + phase + " 1");
  if (order === "reverse") rows.reverse();
  if (order === "shuffle") {
    let seed = 20261220;
    for (let i = rows.length - 1; i > 0; i--) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [rows[i], rows[j]] = [rows[j], rows[i]];
    }
  }
  return [".model shared", ".inputs a b", ".outputs " + root, ...rows, ".end"].join("\n");
}
