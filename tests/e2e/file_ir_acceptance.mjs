import { observeContext } from "./acceptance_diagnostics.mjs";

const reads = new Set(["inputs", "restore-open", "startup-open", "input-ir", "restore-ir", "startup-ir"]);
const markers = [
  "discarded_server_comment_430", "discarded_attachment_source_327", "discarded_server_graph_comment_202612",
  "private_local_comment_351", "local_only_graph_comment_307", "module local_", "module chip(", "module top(",
  "module alpha(", "module beta(", "module replacement(", "point at rt slack", ".model ci_metadata",
  "digraph network {", "ci,oldCiLv,newCiLv", "library(streamed)", "0.123456,0.123456,", "library(alpha){",
  "library(beta){", '{"kind":"netlist-', '{"module":"top","points"'
];

function hasSource(text) {
  const plain = text.replaceAll('\\"', '"');
  return markers.some(marker => plain.includes(marker));
}

function increment(counts, kind) {
  counts[kind] = (counts[kind] || 0) + 1;
}

// Inspect actual HTTP responses in memory. Keep neither bodies nor page IDs,
// access grants, source names, stack traces or complete request URLs.
export async function observeFileIrAcceptance({context, adapter, scenario, report}) {
  if (!process.env.NGB_RELEASE_EVIDENCE) return async () => {};
  if (!process.env.NGB_RELEASE_AUDIT || !process.env.NGB_RELEASE_COMMIT)
    throw new Error("File IR release evidence requires diagnostics and commit identity");
  await observeContext(context, adapter + "-" + scenario);
  report.commit = process.env.NGB_RELEASE_COMMIT;
  report.scenario = scenario;
  const ir = report.ir = {rawRequests:0, uploads:0, leaked:0, unreadable:0, bytes:0, cancelledFrames:0,
    channels:{"input-ir":0, "restore-ir":0, "startup-ir":0}, frames:{}, completed:{}};
  const pending = [];
  const requests = new WeakMap();
  function requestStarted(request) {
    if (request.method() !== "POST") return;
    try {
      if (hasSource(request.postData() || "")) ir.uploads++;
      if (!request.url().endsWith("/__ngb/workbench")) return;
      const {op, inputId, index, id} = request.postDataJSON();
      if (op === "input-chunk") ir.rawRequests++;
      if (reads.has(op)) requests.set(request, {op, inputId, index, cancelling:scenario === "standard" && id === "shared-A"});
    } catch { ir.unreadable++; }
  }
  async function inspect(response, {op, inputId, index, cancelling}) {
    const body = await response.body();
    const text = body.toString("utf8");
    if (hasSource(text)) ir.leaked++;
    const packet = JSON.parse(text);
    if (packet.error) return;
    if (op === "manifest") {
      if (packet.version !== 2 || Object.keys(packet).length !== 1) ir.leaked++;
    } else if (Object.hasOwn(ir.channels, op)) {
      // A long parse can return several progress replies for the same index.
      if (packet.pending === true && ["read", "parse"].includes(packet.progress?.phase) &&
          Object.keys(packet).length === 2) return;
      const {frame} = packet;
      if (frame?.version !== 1 || frame.id !== inputId || frame.index !== index ||
          typeof frame.done !== "boolean" || !Array.isArray(frame.tokens) || !frame.tokens.length ||
          !/^[a-z][a-z-]{0,30}$/.test(frame.kind) || Object.keys(packet).length !== 1) {
        ir.unreadable++;
        return;
      }
      ir.bytes += body.length;
      ir.channels[op]++;
      // The first response held by the cancellation barrier may already
      // contain this entire tiny model, or it may still be parsing.
      if (cancelling && frame.done && frame.kind === "liberty") ir.cancelledFrames++;
      increment(ir.frames, frame.kind);
      if (frame.done) increment(ir.completed, frame.kind);
    } else {
      const files = op === "inputs" ? packet.files : op === "restore-open" ? [packet.file] : Object.values(packet.inputs);
      for (const file of files) {
        if (Object.hasOwn(file, "text") || (!file.error && file.source?.version !== 1)) ir.leaked++;
      }
    }
  }
  function responseReceived(response) {
    const request = response.request();
    const fields = requests.get(request) ?? (request.url().endsWith("/__ngb_startup__.json") && {op:"manifest"});
    if (fields) pending.push(inspect(response, fields).catch(() => { ir.unreadable++; }));
  }
  context.on("request", requestStarted);
  context.on("response", responseReceived);
  return async () => {
    context.off("request", requestStarted);
    context.off("response", responseReceived);
    await Promise.all(pending);
  };
}
