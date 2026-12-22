import { observeContext } from "./acceptance_diagnostics.mjs";

const reads = new Set(["inputs", "restore-open", "startup-open", "picker-files", "input-ir", "restore-ir", "startup-ir"]);
const markers = [
  "discarded_server_comment_430", "discarded_attachment_source_327", "discarded_server_graph_comment_202612",
  "private_local_comment_351", "local_only_graph_comment_307", "module local_", "module chip(", "module top(",
  "module alpha(", "module beta(", "module replacement(", "point at rt slack", ".model ci_metadata",
  "digraph network {", "ci,oldCiLv,newCiLv", "library(streamed)", "0.123456,0.123456,", "library(alpha){",
  "library(beta){", '{"kind":"netlist-', '{"module":"top","points"'
];

function unescapeJson(text) {
  return text.replace(/\\u([\da-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replaceAll('\\"', '"');
}

function hasSource(text) {
  const plain = unescapeJson(text);
  if (markers.some(marker => plain.includes(marker))) return true;
  for (const [encoded] of plain.matchAll(/[a-z\d+/_-]{12,}={0,2}/gi)) {
    const decoded = unescapeJson(Buffer.from(encoded, "base64").toString("utf8"));
    if (markers.some(marker => decoded.includes(marker))) return true;
  }
  return false;
}

// Reassemble only actual string continuations. Adjacent model fields, tabs
// and replayed frames must never be concatenated to manufacture a marker.
function checkFragments(streams, frame) {
  const state = frame.index === 0 ? {next:0, tail:""} : streams.get(frame.id);
  if (!state || frame.index > state.next) throw new Error("Missing IR frame");
  if (frame.index < state.next) return false;
  state.next++;
  let leaked = false;
  for (const token of frame.tokens) {
    const part = Array.isArray(token) && (token[0] === "part" || token[0] === "utf16");
    if (!part && !state.tail) continue;
    if (!part && typeof token !== "string") throw new Error("Interrupted IR string");
    const value = !part ? token : token[0] === "part" ? token[1] :
      token[1].replace(/..../g, hex => String.fromCharCode(parseInt(hex, 16)));
    const text = state.tail + value;
    leaked ||= hasSource(text);
    // Retain only enough overlap for escaped markers, aligned to Base64 quartets.
    state.tail = part ? text.slice(Math.max(0, Math.floor((text.length - 512) / 4) * 4)) : "";
  }
  if (frame.done && state.tail) throw new Error("Incomplete IR string");
  streams.set(frame.id, state);
  return leaked;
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
  const pages = new WeakMap();
  const requests = new WeakMap();
  const inspected = new WeakSet();
  const endpoint = "**/__ngb/workbench";
  // Chromium can discard a context-update response as soon as its document
  // navigates away. Inspect the actual reply before handing it to that page.
  // Forward it once. Never retry a POST, including on a navigation race.
  async function captureUpdate(route) {
    const request = route.request();
    if (request.method() !== "POST" || request.postDataJSON()?.op !== "context-update")
      return route.fallback();
    inspected.add(request);
    let response;
    try {
      response = await route.fetch({maxRedirects:0, maxRetries:0});
      if (hasSource((await response.body()).toString("utf8"))) ir.leaked++;
      await route.fulfill({response});
    } catch {
      ir.unreadable++;
      await route.abort().catch(() => {});
    } finally {
      await response?.dispose();
    }
  }
  function routeUpdate(route) {
    const work = captureUpdate(route);
    pending.push(work);
    return work;
  }
  function requestStarted(request) {
    if (request.method() !== "POST") return;
    try {
      if (hasSource(request.postData() || "")) ir.uploads++;
      if (!request.url().endsWith("/__ngb/workbench")) return;
      const {op, inputId, index, id} = request.postDataJSON();
      if (op === "input-chunk") ir.rawRequests++;
      requests.set(request, {op:reads.has(op) ? op : "control", inputId, index,
        cancelling:scenario === "standard" && id === "shared-A"});
    } catch { ir.unreadable++; }
  }
  async function inspect(response, {op, inputId, index, cancelling}) {
    const body = await response.body().catch(error => {
      // A poll can be interrupted by the intentional page close/reload.
      if (op === "control" && (response.request().failure() || response.request().frame().page().isClosed())) return null;
      throw error;
    });
    if (!body) return;
    const text = body.toString("utf8");
    const leaked = hasSource(text);
    if (leaked) ir.leaked++;
    if (op === "control") return;
    const packet = JSON.parse(text);
    if (packet.error) return;
    if (op === "manifest") {
      const targetOnly = scenario !== "attachment" && packet.version === 1 && packet.inputs && !Object.keys(packet.inputs).length;
      if (!targetOnly && (packet.version !== 2 || Object.keys(packet).length !== 1)) ir.leaked++;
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
      const page = response.request().frame();
      if (!pages.has(page)) pages.set(page, new Map());
      if (checkFragments(pages.get(page), frame) && !leaked) ir.leaked++;
      ir.bytes += body.length;
      ir.channels[op]++;
      // The first response held by the cancellation barrier may already
      // contain this entire tiny model, or it may still be parsing.
      if (cancelling && frame.done && frame.kind === "liberty") ir.cancelledFrames++;
      increment(ir.frames, frame.kind);
      if (frame.done) increment(ir.completed, frame.kind);
    } else {
      const files = op === "startup-open" ? Object.values(packet.inputs) : op === "restore-open" ? [packet.file] : packet.files;
      for (const file of files) {
        if (Object.hasOwn(file, "text") || (!file.error && file.source?.version !== 1)) ir.leaked++;
      }
    }
  }
  function responseReceived(response) {
    const request = response.request();
    if (inspected.has(request)) return;
    const fields = requests.get(request) ?? (/\/__ngb_startup(?:_target)?__\.json$/.test(request.url()) && {op:"manifest"});
    if (fields) pending.push(inspect(response, fields).catch(() => { ir.unreadable++; }));
  }
  context.on("request", requestStarted);
  context.on("response", responseReceived);
  await context.route(endpoint, routeUpdate);
  return async () => {
    await context.unroute(endpoint, routeUpdate);
    context.off("request", requestStarted);
    context.off("response", responseReceived);
    await Promise.all(pending);
  };
}
