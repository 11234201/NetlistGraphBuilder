import { randomUUID } from "node:crypto";
import { failure } from "./workbench_files.mjs";
import { libraryInputError } from "./liberty_ir_job.mjs";

const maxEntries = 256;
const denied = () => failure("ACCESS_DENIED", "Reselect the saved input on this page");
export const netlistLimits = transfer => ({...transfer, maxBytes:16 * 1024 ** 2});

// Registrations outlive a connection, never a page. Neither a job token nor
// the reference alone grants access. Always resolve and authorize again.
export function rememberSources(page, candidates) {
  page.savedInputs ??= new Map();
  for (const [ref, input] of candidates) {
    page.savedInputs.set(ref, input);
    if (page.savedInputs.size > maxEntries) page.savedInputs.delete(page.savedInputs.keys().next().value);
  }
}

export function closeRestore(page) {
  const active = page.restoring;
  delete page.restoring;
  clearTimeout(active?.timer);
  active?.task?.close();
}

function refresh(page, active) {
  clearTimeout(active.timer);
  active.timer = setTimeout(() => {
    if (page.restoring === active) closeRestore(page);
  }, 45_000);
  active.timer.unref();
}

export function createInputRestore(files, attach, transfer, report) {
  async function open(page, request) {
    const saved = page.savedInputs?.get(request.serverRef);
    if (!saved || saved.connection === page.connection ||
        ["path", "text", "argv"].some(key => Object.hasOwn(request, key))) throw denied();
    closeRestore(page);
    const active = page.restoring = {ref:request.serverRef, id:randomUUID(), name:saved.name};
    refresh(page, active);
    let input;
    try {
      input = await files.openSource(saved.path, true, netlistLimits(transfer));
      if (active !== page.restoring) throw failure("CANCELLED", "Restore interrupted");
      if (page.savedInputs.get(active.ref) !== saved) throw denied();
      const { canonical, stamp } = input.fileIdentity();
      if (canonical !== saved.canonical || stamp !== saved.stamp || input.name !== saved.name)
        throw failure("FILE_CHANGED", "Saved file has changed. Reselect the file.");
      active.task = attach(input, active.id, false, "netlist");
      return {file:{name:input.name,source:{id:active.id,version:1,kind:"netlist",
        size:input.size,compressed:false,serverRef:active.ref}}};
    } catch (error) {
      if (input) await input.close().catch(() => {});
      if (active !== page.restoring) throw failure("CANCELLED", "Restore interrupted");
      closeRestore(page);
      throw diagnostic(error, page, active, request.op);
    }
  }
  function diagnostic(error, page, active, operation) {
    const shown = libraryInputError(error, active.name);
    report("workbench.restore_failed", {page, id:active.id}, operation, error.path ? shown : error, active.name);
    return shown;
  }
  return async (page, request) => {
    if (!page.netlistIr) throw failure("UNAVAILABLE", "Netlist restore is unavailable");
    if (request.op === "restore-open") return open(page, request);
    const active = page.restoring;
    if (!active?.task || request.id !== active.ref || request.inputId !== active.id) throw denied();
    if (request.op === "restore-close") {
      closeRestore(page);
      return {};
    }
    try {
      const packet = await active.task.readFrame(request.index);
      if (active !== page.restoring) throw failure("CANCELLED", "Restore interrupted");
      if (packet.pending || request.index !== active.last) {
        refresh(page, active);
        active.last = request.index;
      }
      return packet;
    } catch (error) {
      if (active !== page.restoring) throw failure("CANCELLED", "Restore interrupted");
      if (error.code === "INVALID_STATE" || error.code === "INVALID_ARGUMENT") throw error;
      closeRestore(page);
      throw diagnostic(error, page, active, request.op);
    }
  };
}
