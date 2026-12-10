import { bindAdjustPanel } from "../ui/adjustPanel.js";

export function createInspectorAdjustments({ debugEditing, readMode, readSingleNode, readSingleSize, services,
  rerenderPreservingView, reportSizeFailure, readDetails }) {
  function bindInstanceAdjustPanel(side, node) {
    if (!node || !debugEditing.isActive(readMode())) return;
    const handlers = side ? compareAdjustHandlers(side, node) : singleAdjustHandlers(node);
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
  function singleAdjustHandlers(node) {
    const instance = services.getNodeInstance(node);
    return debugEditing.guardHandlers(readMode, {
      onSizeChange: (size) => updateNodeSize(node.id, size),
      onResetSize: () => {
        services.updateSingleOverrides((overrides) => overrides.nodeSizes.delete(node.id));
        rerenderPreservingView(node.id);
        services.setStatus(`${node.label}: size reset`);
      },
      onPropertyChange: (property, value) => updateNodeProperty(node.id, property, value),
      onResetProperties: () => {
        services.updateSingleOverrides((overrides) => delete overrides.graphOverrides.nodeProperties[node.id]);
        rerenderPreservingView(node.id);
        services.setStatus(`${node.label}: properties reset`);
      },
      onPinDirectionChange: (pin, direction) => updateCellPinDirection(node, pin, direction),
      onResetPinDirections: () => {
        if (instance) {
          services.updateSingleOverrides((overrides) => delete overrides.graphOverrides.cellPinDirections[instance]);
        }
        rerenderPreservingView(node.id);
        services.setStatus(`${node.label}: pin directions reset`);
      }
    });
  }

  function editNodeOverride(side, node, operation, ...args) {
    const handlers = side ? compareAdjustHandlers(side, node) : singleAdjustHandlers(node);
    return handlers[operation](...args);
  }

  function compareAdjustHandlers(side, node) {
    const instance = services.getNodeInstance(node);
    return debugEditing.guardHandlers(readMode, {
      onSizeChange: (size) => {
        services.updateCompareOverrides(side, (overrides) => overrides.nodeSizes.set(node.id, {
          width: services.clamp(Number(size.width), 24, 420),
          height: services.clamp(Number(size.height), 12, 260)
        }));
        services.renderCompareGraphs();
      },
      onResetSize: () => {
        services.updateCompareOverrides(side, (overrides) => overrides.nodeSizes.delete(node.id));
        services.renderCompareGraphs();
      },
      onPropertyChange: (property, value) => {
        if (!services.isEditableNodeProperty(property)) return;
        const trimmed = String(value ?? "").trim();
        services.updateCompareOverrides(side, (snapshot) => {
          const overrides = snapshot.graphOverrides.nodeProperties;
          overrides[node.id] ||= {};
          if (trimmed) overrides[node.id][property] = trimmed;
          else delete overrides[node.id][property];
          if (Object.keys(overrides[node.id]).length === 0) delete overrides[node.id];
        });
        services.renderCompareGraphs();
      },
      onResetProperties: () => {
        services.updateCompareOverrides(side, (overrides) => delete overrides.graphOverrides.nodeProperties[node.id]);
        services.renderCompareGraphs();
      },
      onPinDirectionChange: (pin, direction) => {
        if (!instance) return;
        services.updateCompareOverrides(side, (overrides) => {
          const pins = overrides.graphOverrides.cellPinDirections[instance] ||= {};
          pins[pin] = direction;
        });
        services.renderCompareGraphs();
      },
      onResetPinDirections: () => {
        if (instance) services.updateCompareOverrides(side, (overrides) => delete overrides.graphOverrides.cellPinDirections[instance]);
        services.renderCompareGraphs();
      }
    });
  }

  function updateNodeSize(nodeId, size) {
    if (!debugEditing.isActive(readMode())) return;
    const node = readSingleNode(nodeId);
    if (!node) {
      return;
    }

    const nextSize = {
      width: services.clamp(Number(size.width), 24, 420),
      height: services.clamp(Number(size.height), 12, 260)
    };
    const previous = readSingleSize(nodeId);
    if (previous?.width === nextSize.width && previous?.height === nextSize.height) {
      return;
    }

    services.updateSingleOverrides((overrides) => overrides.nodeSizes.set(nodeId, nextSize));
    rerenderPreservingView(nodeId);
    services.setStatus(`${node.label}: width=${nextSize.width}, height=${nextSize.height}`);
  }

  function updateNodeProperty(nodeId, property, value) {
    if (!debugEditing.isActive(readMode())) return;
    const node = readSingleNode(nodeId);
    if (!node || !services.isEditableNodeProperty(property)) {
      return;
    }
    const trimmed = String(value ?? "").trim();
    services.updateSingleOverrides((overrides) => {
      const properties = overrides.graphOverrides.nodeProperties[nodeId] ||= {};
      if (trimmed === "") delete properties[property];
      else properties[property] = trimmed;
      if (Object.keys(properties).length === 0) delete overrides.graphOverrides.nodeProperties[nodeId];
    });
    rerenderPreservingView(nodeId);
    services.setStatus(`${node.label}: ${property} updated`);
  }

  function updateCellPinDirection(node, pinName, direction) {
    if (!debugEditing.isActive(readMode())) return;
    const instance = services.getNodeInstance(node);
    if (!instance || (direction !== "input" && direction !== "output")) {
      return;
    }
    services.updateSingleOverrides((overrides) => {
      const pins = overrides.graphOverrides.cellPinDirections[instance] ||= {};
      pins[pinName] = direction;
    });
    rerenderPreservingView(node.id);
    services.setStatus(`${node.label}.${pinName}: ${direction}`);
  }

  return { bindInstanceAdjustPanel, editNodeOverride, updateNodeSize, updateNodeProperty, updateCellPinDirection };
}
