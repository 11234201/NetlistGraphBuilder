import { readProviderWorkspaceFailure } from "../application/provider_workspace.js";
import { wasProviderRequestReported } from "../platform/provider_client.js";
import { readErrorField } from "../foundation/log_details.js";
import { writeProcessLogSafely } from "./processLog.js";

const reported = new WeakSet();
export function reportProviderWorkspaceFailure(error, context, { logProcess, setStatus }, onFailed) {
  const source = readProviderWorkspaceFailure(error);
  if (!source) return false;
  const code = readErrorField(error, "code") || "provider.workspace-failed";
  if (!wasProviderRequestReported(error) && !reported.has(error)) {
    reported.add(error);
    const level = ["provider.busy", "provider.stale-revision", "provider.budget-exceeded", "provider.unsupported-source-span", "provider.unsupported-query"].includes(code) ? "warning" : "error";
    writeProcessLogSafely(logProcess, level, "graph", "Provider graph query failed", {
      operation: source.operation, code, outcome: "retained-workspace",
      documentId: source.documentId, documentRevision: source.documentRevision,
      jobId: source.jobId, sessionId: source.sessionId, ...source, ...context, error });
  }
  setStatus("Provider graph query failed; previous view retained");
  onFailed?.(error);
  return true;
}
