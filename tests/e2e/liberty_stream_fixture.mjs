import { open } from "node:fs/promises";

// Real numeric timing/power rows are written sequentially, never sparse padding.
export async function writeLargeLiberty(path, sizeBytes, { name = "streamed", broken = false } = {}) {
  const prefix = `library(${name}){cell(ODD){pin(X){direction:input;}pin(Y){direction:input;}
pin(RESULT){direction:output;function:"!(X Y)";\n`;
  const values = "0.123456,".repeat(512);
  const row = `timing(){related_pin:"X";cell_rise(table){values("${values}");}}
internal_power(){related_pin:"Y";rise_power(table){values("${values}");}}\n`;
  const suffix = `}}cell(TAIL){pin(X){direction:input;}pin(Y){direction:input;}
pin(R){direction:output;function:"X ^ Y";}}${broken ? '"unterminated' : "}"}\n`;
  const count = Math.floor((sizeBytes - prefix.length - suffix.length) / row.length);
  if (count < 1) throw new Error("Liberty stream fixture must contain numeric tables");
  const file = await open(path, "wx");
  try {
    await file.writeFile(prefix);
    const batch = row.repeat(64);
    for (let left = count; left > 0; left -= 64) await file.writeFile(left >= 64 ? batch : row.repeat(left));
    await file.writeFile(" ".repeat(sizeBytes - prefix.length - suffix.length - count * row.length) + suffix);
  } finally { await file.close(); }
  return { sizeBytes, numericRows: count * 2, library: name };
}
