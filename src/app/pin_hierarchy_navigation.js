import { buildModuleHierarchy } from "../domains/netlist/module_hierarchy.js";
import { readNetlistConnectivityTemplates } from "../domains/netlist/netlist_feature.js";
import { resolveStepIntoPinTarget, resolveStepOutPortTarget } from "../domains/netlist/pin_hierarchy_jump.js";
import { errorMessage } from "../foundation/log_details.js";
import { writeProcessLogSafely } from "./processLog.js";
import { resolveChildOccurrence, resolveParentOccurrence } from "./moduleNavigation.js";
import { hasHierarchyImplementation } from "../domains/netlist/netlist_presentation_policy.js";

export function createPinHierarchyNavigation({ readContext, chooseOccurrence, openTarget, setStatus, logProcess }) {
  let latestRequest = 0;
  return async function navigate(hit) {
    const context = readContext(hit.side);
    const node = context?.graph?.nodes.find(item => item.id === hit.nodeId);
    if (!node || !context.document) return;
    const requestId = ++latestRequest;
    const isCurrent = () => {
      if (requestId !== latestRequest) return false;
      const current = readContext(hit.side);
      return current?.graph === context.graph && current.document === context.document;
    };
    const report = (level, code, message, error, reason) => {
      writeProcessLogSafely(logProcess, level, "navigation", message, {
        operation: "hierarchy.step", code, requestId, side: hit.side,
        view: hit.side ? "compare" : "single", sessionId: context.sessionId,
        sessionRevision: context.sessionRevision, span: node.ref?.span,
        documentId: context.document.documentId, documentRevision: context.document.sourceRevision,
        moduleName: context.moduleName, rootModuleName: context.rootModuleName, occurrencePath: context.occurrencePath || [],
        ...(hit.kind === "module" ? { nodeId: node.id, targetModuleName: node.referencedModuleName } :
          { pinName: hit.pinName || hit.portName }),
        outcome: "previous-workspace-retained", ...(reason && { reason }), ...(error && { error })
      });
    };
    try {
      const templates = hit.kind !== "module" && readNetlistConnectivityTemplates(context.document, context.connectivityOptions);
      let target;
      if (hit.kind === "module" || hit.kind === "pin") {
        // Resolve the parent before looking up the effective formal pin. In
        // particular, separate occurrences can have different parameters.
        let resolution = hit.kind === "module" || hasHierarchyImplementation(node)
          ? resolveParentOccurrence(context) : { ok: true, parent: context };
        if (resolution.reason === "ambiguous-parent") {
          const occurrence = await chooseOccurrence(resolution.occurrences, context.moduleName, resolution.truncated);
          if (!occurrence || !isCurrent()) return;
          resolution = { ok: true, parent: occurrence };
        }
        target = !resolution.ok ? resolution : hit.kind === "module" ? resolveChildOccurrence(context, node, resolution)
          : resolveStepIntoPinTarget(templates, resolution.parent, node.ref.instance, hit.pinName, hit.terminalId);
      } else {
        const roots = context.occurrencePath?.length ? [] : buildModuleHierarchy(context.document.model);
        target = resolveStepOutPortTarget(templates, roots, context, hit.portName, hit.portNet);
        if (target.reason === "ambiguous-parent") {
          const occurrence = await chooseOccurrence(target.occurrences, context.moduleName, roots.truncated);
          if (!occurrence || !isCurrent()) return;
          target = resolveStepOutPortTarget(templates, roots, { ...context, ...occurrence }, hit.portName, hit.portNet);
        }
      }
      if (target.reason === "already-at-top") {
        setStatus("Already at top-level module");
        return;
      }
      if (!target.ok) {
        const message = target.reason === "blackbox" ? "No implementation is available for this blackbox pin"
          : target.reason === "occurrence-limit" ? "Parent occurrence could not be resolved within the hierarchy limit"
            : "No verified connection across this module pin";
        setStatus(message);
        report("warning", hit.kind === "module" ? "hierarchy.parent-unresolved" : "hierarchy.pin-unresolved", message, null, target.reason);
        return;
      }
      await openTarget(target, hit.side, isCurrent);
    } catch (error) {
      if (!isCurrent() || error?.name === "AbortError") return;
      const message = `Hierarchy step failed: ${errorMessage(error)}`;
      setStatus(message);
      report("error", "hierarchy.step-failed", message, error);
    }
  };
}
