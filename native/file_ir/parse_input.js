// Loaded only by the isolated file parser. The host supplies a bounded byte
// stream on stdin and an output pipe. It has no filename or module search API.
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createSourceIdentity } from "../../src/persistence/source_identity.js";
import { importTimingSource } from "../../src/domains/netlist/timing_import.js";
import { getLayoutGoldenState } from "../../src/domains/netlist/layout_golden.js";
import { importAigSource } from "../../src/domains/aig/aig_import.js";
import { isAigCiLevelText, readAigCiLevelRows } from "../../src/domains/aig/aig_ci_level_text.js";
import { readAigLevelRows } from "../../src/domains/aig/aig_level_text.js";
import { parseCellConfig } from "../../src/infer/cellConfig.js";
import { createLibertyInterfaceExtractor } from "../../src/parser/liberty_interface_extractor.js";
import { prepareLibertyImport } from "../../src/domains/netlist/liberty_import.js";
import { LIBERTY_LIMITS } from "../../src/contracts/liberty.js";
import { encodeFileIrFrames } from "../../src/foundation/file_ir_frames.js";
import { serializeWorkerError } from "../../src/foundation/worker_error.js";

function check(condition, code, message) {
  if (!condition) throw Object.assign(new Error(message), { code });
}

function parse(kind, text, name, projection) {
  switch (kind) {
    case "liberty": {
      const steps = prepareLibertyImport(text, { name: projection ? name + " [interface]" : name });
      let result;
      do { result = steps.next(); } while (!result.done);
      return projection ? { ...result.value, sourceProjection: projection } : result.value;
    }
    case "netlist": {
      const model = parseVerilog(text);
      check(model.modules.length, "netlist.empty", "No module declarations found");
      return { name, size: text.length, parsed: model, identity: createSourceIdentity(name, text) };
    }
    case "timing": return importTimingSource(text, { name });
    case "golden": {
      const { golden, ...candidate } = getLayoutGoldenState(text);
      return candidate;
    }
    case "aig": return importAigSource(text, { name });
    case "level": {
      const file = { name, text };
      return isAigCiLevelText(text)
        ? { format: "ci", rows: [...readAigCiLevelRows(file)] }
        : { format: "level", rows: [...readAigLevelRows(file)] };
    }
    case "cell-config": return parseCellConfig(text);
    default: throw new Error("Unknown input kind");
  }
}

function run({ id, name, version, kind, size, compressed }) {
  const library = kind === "liberty";
  check(version === 1 && typeof id === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(id) &&
    typeof name === "string" && name.length && !/[/\\\0\r\n]/.test(name) &&
    ["liberty", "netlist", "timing", "golden", "cell-config", "aig", "level"].includes(kind) &&
    typeof compressed === "boolean" && (library || !compressed), "INVALID_ARGUMENT", "Invalid input descriptor");
  check(Number.isSafeInteger(size) && size >= 0 &&
    size <= (library ? LIBERTY_LIMITS.maxSourceBytes : 16 * 1024 ** 2), "FILE_LIMIT", "File exceeds byte limit");

  const extractor = library && (compressed || size > LIBERTY_LIMITS.maxBytes)
    ? createLibertyInterfaceExtractor({ name }) : null;
  let retainedBytes = 0, bytes = 0, lastUpdate = performance.now();
  const parts = [];
  for (;;) {
    const chunk = readInput(compressed, size);
    if (chunk === null) break;
    bytes += chunk.length;
    check(bytes <= LIBERTY_LIMITS.maxSourceBytes, "liberty.source-limit", "Expanded file exceeds byte limit");
    const text = extractor ? extractor.feed(chunk.text).join("") : chunk.text;
    if (text) {
      retainedBytes += encodeUtf8(text).byteLength;
      check(retainedBytes <= LIBERTY_LIMITS.maxBytes, "liberty.interface-limit", "Retained input exceeds byte limit");
      parts.push(text);
    }
    if (performance.now() - lastUpdate >= 200) {
      publish(JSON.stringify({ progress: { phase: "read", bytes, retainedBytes } }));
      lastUpdate = performance.now();
    }
  }
  extractor?.finish();
  const projection = extractor && { kind: "interface", fileName: name, rawBytes: size, expandedBytes: bytes, retainedBytes };
  publish(JSON.stringify({ progress: { phase: "parse" } }));
  const model = parse(kind, parts.join(""), name, projection);
  for (const frame of encodeFileIrFrames(model, { id, kind })) publish(JSON.stringify({ frame }));
}

try {
  run(JSON.parse(inputDescriptor));
} catch (reason) {
  const error = serializeWorkerError(reason);
  error.code ||= "INPUT_PARSE_FAILED";
  publish(JSON.stringify({ error }), true);
}
