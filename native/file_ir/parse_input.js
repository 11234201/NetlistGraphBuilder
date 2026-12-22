// Loaded only by the isolated file parser. The host supplies a bounded byte
// stream on stdin and an output pipe. It has no filename or module search API.
import { parseTextInput } from "./parse_text.js";
import { createLibertyInterfaceExtractor } from "../../src/parser/liberty_interface_extractor.js";
import { prepareLibertyImport } from "../../src/domains/netlist/liberty_import.js";
import { LIBERTY_LIMITS } from "../../src/contracts/liberty.js";
import { encodeFileIrFrames } from "../../src/foundation/file_ir_frames.js";
import { serializeWorkerError } from "../../src/foundation/worker_error.js";

function check(condition, code, message) {
  if (!condition) throw Object.assign(new Error(message), { code });
}

function parseLibrary(text, name, projection) {
  const steps = prepareLibertyImport(text, { name: projection ? name + " [interface]" : name });
  let result;
  do { result = steps.next(); } while (!result.done);
  return projection ? { ...result.value, sourceProjection: projection } : result.value;
}

function run({ id, name, version, kind, size, compressed, target }) {
  const library = kind === "liberty";
  check(version === 1 && typeof id === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(id) &&
    typeof name === "string" && name.length && !/[/\\\0\r\n]/.test(name) &&
    ["liberty", "netlist", "timing", "golden", "attachment-json", "cell-config", "aig", "level"].includes(kind) &&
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
  const model = library ? parseLibrary(parts.join(""), name, projection) : parseTextInput(kind, parts.join(""), name, target);
  for (const frame of encodeFileIrFrames(model, { id, kind })) publish(JSON.stringify({ frame }));
}

try {
  run(JSON.parse(inputDescriptor));
} catch (reason) {
  const error = serializeWorkerError(reason);
  error.code ||= "INPUT_PARSE_FAILED";
  publish(JSON.stringify({ error }), true);
}
