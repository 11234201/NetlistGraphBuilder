import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, rename, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";
import { StringDecoder } from "node:string_decoder";
import { LIBERTY_LIMITS } from "../src/contracts/liberty.js";
import { parseLiberty } from "../src/parser/liberty_parser.js";
import { buildLibertyModel } from "../src/infer/liberty_model.js";
import { createProcessLog, writeProcessLogSafely } from "../src/app/processLog.js";

import { createLibertyInterfaceExtractor } from "../src/parser/liberty_interface_extractor.js";
export { createLibertyInterfaceExtractor } from "../src/parser/liberty_interface_extractor.js";

/** Stream original bytes, then validate the small extracted source with the
 * unchanged production parser/model before publishing either output artifact.
 */
export async function extractLibertyInterfaces(input, output, { metadataPath = `${output}.json`,
  maxInputBytes = 2 * 1024 ** 3, maxOutputBytes = LIBERTY_LIMITS.maxBytes } = {}) {
  const paths = [input, output, metadataPath].map((path) => resolve(path));
  if (new Set(paths).size !== paths.length) throw new Error("Input, interface output and metadata paths must differ");
  const info = await stat(paths[0]);
  if (info.size > maxInputBytes) throw new Error("maxInputBytes exceeded before extraction");
  const suffix = `.part-${process.pid}-${randomUUID()}`, temporary = paths[1] + suffix, metadataTemporary = paths[2] + suffix;
  const originalHash = createHash("sha256"), expandedHash = createHash("sha256"), interfaceHash = createHash("sha256");
  const decoder = new StringDecoder("utf8"), extractor = createLibertyInterfaceExtractor({ name: paths[0] });
  let handle, raw, decoded, expandedBytes = 0, interfaceBytes = 0;
  try {
    handle = await open(temporary, "wx");
    const consume = async (text) => {
      const data = Buffer.from(extractor.feed(text).join(""));
      interfaceBytes += data.length;
      if (interfaceBytes > maxOutputBytes) throw new Error("maxOutputBytes exceeded in extracted interface");
      if (data.length) { interfaceHash.update(data); await handle.writeFile(data); }
    };
    raw = createReadStream(paths[0], { highWaterMark: 65536 });
    raw.on("data", (chunk) => originalHash.update(chunk));
    decoded = paths[0].endsWith(".gz") ? raw.pipe(createGunzip({ chunkSize: 65536 })) : raw;
    raw.on("error", (error) => decoded.destroy(error));
    for await (const chunk of decoded) {
      expandedBytes += chunk.length;
      if (expandedBytes > maxInputBytes) throw new Error("maxInputBytes exceeded while expanding library");
      expandedHash.update(chunk); await consume(decoder.write(chunk));
    }
    await consume(decoder.end()); extractor.finish(); await handle.close(); handle = null;
    const text = await readFile(temporary, "utf8");
    const model = buildLibertyModel(parseLiberty(text, { name: paths[0] }));
    const metadata = { schemaVersion: 1, method: "streamed-liberty-interface-v1", fileName: paths[0],
      originalBytes: info.size, expandedBytes, interfaceBytes, originalSha256: originalHash.digest("hex"),
      expandedSha256: expandedHash.digest("hex"), interfaceSha256: interfaceHash.digest("hex"),
      libraries: model.libraries.map((library) => library.name), cells: model.cellCount,
      limits: { maxInputBytes, maxOutputBytes, maxStatement: LIBERTY_LIMITS.maxToken, maxDepth: LIBERTY_LIMITS.maxDepth },
      omitted: ["timing/power numeric tables", "non-interface metadata", "test_cell auxiliary test views"],
      compatibility: "Only omitted attributes may end at a newline without a semicolon; retained expressions are copied verbatim." };
    const metadataHandle = await open(metadataTemporary, "wx");
    try { await metadataHandle.writeFile(JSON.stringify(metadata, null, 2) + "\n"); } finally { await metadataHandle.close(); }
    await rename(temporary, paths[1]); await rename(metadataTemporary, paths[2]);
    return metadata;
  } finally {
    raw?.destroy(); decoded?.destroy();
    // Cleanup must never replace a parser/read/write failure with its own error.
    await Promise.allSettled([handle?.close(), rm(temporary, { force: true }), rm(metadataTemporary, { force: true })]);
  }
}

export async function runLibertyInterfaceExtraction(argv, { logProcess } = {}) {
  try {
    if (argv.length !== 2) throw new Error("Usage: node tools/extract_liberty_interfaces.mjs input.lib[.gz] output.lib");
    return { exitCode: 0, output: { status: "ok", metadata: await extractLibertyInterfaces(...argv) } };
  } catch (error) {
    const details = { operation: "liberty.interfaces.extract", code: "liberty.interface-extraction-failed",
      fileName: argv[0], result: "extraction-failed", error };
    const log = createProcessLog({ capacity: 1 });
    const diagnostic = log.append({ level: "error", phase: "parse", message: "Liberty interface extraction failed", details });
    if (logProcess) writeProcessLogSafely(logProcess, "error", "parse", diagnostic.message, details);
    return { exitCode: 1, output: { status: "error", diagnostic } };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { exitCode, output } = await runLibertyInterfaceExtraction(process.argv.slice(2));
  process.stdout.write(JSON.stringify(output, null, 2) + "\n"); process.exitCode = exitCode;
}
