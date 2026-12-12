import { bindAdjustPanel } from "../ui/adjustPanel.js";

export function createInspectorAdjustments({ debugEditing, readMode, readSingleNode, readSingleSize, services,
  rerenderPreservingView, reportSizeFailure, readDetails }) {
  function bindInstanceAdjustPanel(side, node) {
    if (!node || !debugEditing.isActive(readMode())) return;
    const handlers = adjustHandlers(side, node);
    bindAdjustPanel(readDetails(), {
      ...handlers,
      onSizeChange(size) {
        try { handlers.onSizeChange(size); }
        catch (error) {
          reportSizeFailure?.(side, node.id, error);
          throw error;
        }
      }
    });
  }
  function editNodeOverride(side, node, operation, ...args) {
    return adjustHandlers(side, node)[operation](...args);
  }

  function stageChange(side, node, operation, message, edit) {
    const isCurrent = debugEditing.capture(readMode);
    if (!isCurrent()) return;
    const change = {
      edit,
      stage(overrides, commit) {
        const options = { signal: debugEditing.signal,
          activityOptions: { operation, title: "Updating " + node.label, targetId: "adjustLayoutButton" } };
        if (!side) return rerenderPreservingView(node.id, { ...options, readyMessage: message,
          viewCandidate: { single: overrides, isCurrent, commit } });
        const other = side === "left" ? "right" : "left";
        const peer = services.compareViewSessions.readState(other).overrides;
        const compare = Object.fromEntries(Object.entries(overrides).map(([field, value]) =>
          [field, { [side]: value, [other]: peer?.[field] }]));
        return services.renderCompareGraphs({ ...options, viewCandidate: { compare, isCurrent, commit } });
      }
    };
    return side ? services.updateCompareOverrides(side, change) : services.updateSingleOverrides(change);
  }

  function adjustHandlers(side, node) {
    const instance = services.getNodeInstance(node);
    const stage = (...args) => stageChange(side, node, ...args);
    return debugEditing.guardHandlers(readMode, {
      onSizeChange: size => updateNodeSize(node.id, size, side, node),
      onResetSize: () => stage("adjust.size", `${node.label}: size reset`,
        overrides => overrides.nodeSizes.delete(node.id)),
      onPropertyChange: (property, value) => updateNodeProperty(node.id, property, value, side, node),
      onResetProperties: () => stage("adjust.property", `${node.label}: properties reset`,
        overrides => delete overrides.graphOverrides.nodeProperties[node.id]),
      onPinDirectionChange: (pin, direction) => updateCellPinDirection(node, pin, direction, side),
      onResetPinDirections: () => instance && stage("adjust.pin", `${node.label}: pin directions reset`,
        overrides => delete overrides.graphOverrides.cellPinDirections[instance])
    });
  }

  function updateNodeSize(nodeId, size, side = null, target) {
    if (!debugEditing.isActive(readMode())) return;
    const node = target || readSingleNode(nodeId);
    if (!node) return;
    const nextSize = {
      width: services.clamp(Number(size.width), 24, 420),
      height: services.clamp(Number(size.height), 12, 260)
    };
    const previous = side ? services.compareViewSessions.readState(side).overrides?.nodeSizes?.get(nodeId)
      : readSingleSize(nodeId);
    if (previous?.width === nextSize.width && previous?.height === nextSize.height) return;
    return stageChange(side, node, "adjust.size", `${node.label}: width=${nextSize.width}, height=${nextSize.height}`,
      overrides => overrides.nodeSizes.set(nodeId, nextSize));
  }

  function updateNodeProperty(nodeId, property, value, side = null, target) {
    if (!debugEditing.isActive(readMode())) return;
    const node = target || readSingleNode(nodeId);
    if (!node || !services.isEditableNodeProperty(property)) return;
    const trimmed = String(value ?? "").trim();
    return stageChange(side, node, "adjust.property", `${node.label}: ${property} updated`, ({ graphOverrides }) => {
      const current = graphOverrides.nodeProperties;
      const properties = { ...(Object.hasOwn(current, nodeId) && current[nodeId]) };
      if (trimmed === "") delete properties[property];
      else properties[property] = trimmed;
      if (Object.keys(properties).length === 0) delete current[nodeId];
      else graphOverrides.nodeProperties = { ...current, [nodeId]: properties };
    });
  }

  function updateCellPinDirection(node, pinName, direction, side = null) {
    if (!debugEditing.isActive(readMode())) return;
    const instance = services.getNodeInstance(node);
    if (!instance || (direction !== "input" && direction !== "output")) return;
    return stageChange(side, node, "adjust.pin", `${node.label}.${pinName}: ${direction}`, ({ graphOverrides }) => {
      const current = graphOverrides.cellPinDirections;
      graphOverrides.cellPinDirections = { ...current,
        [instance]: { ...(Object.hasOwn(current, instance) && current[instance]), [pinName]: direction } };
    });
  }

  return { bindInstanceAdjustPanel, editNodeOverride, updateNodeSize, updateNodeProperty, updateCellPinDirection };
}
