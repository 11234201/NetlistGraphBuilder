import { getLeafDisplayName, getPortDisplayLabel } from "../../layout/nodeGeometry.js";
import { svgElement, svgText } from "../../render/svg_scene_renderer.js";
import { createOperatorSymbolPrimitives } from "./operator_symbol_primitives.js";
import { resolvePositionedNetlistNodeSymbol } from "./netlist_symbol_strategy.js";
import { createBusAdapterPrimitive } from "./netlist_bus_adapter_scene.js";

export function createNetlistNodePrimitive(node, presentationPolicy = {}) {
  return withSelectionOutline(createNodePrimitive(node, presentationPolicy));
}

function createNodePrimitive(node, presentationPolicy) {
  if (node.kind === "input" || node.kind === "focus-input" || node.kind === "output" || node.kind === "focus-output") {
    return createPortPrimitive(node, node.kind);
  }
  if (node.kind === "implicit" || node.kind === "constant") return createSimplePrimitive(node, node.kind);
  if (node.kind === "hub") return createHubPrimitive(node);
  if (node.kind === "wiring" && ["split", "join"].includes(node.gateKind)) return createWiringPrimitive(node);
  return createCellPrimitive(node, presentationPolicy);
}

function createWiringPrimitive(node) {
  if (node.busAdapter) return createBusAdapterPrimitive(node, nodeAttributes(node, `node wiring ${node.gateKind} bus-adapter`));
  const { x, y, width, height } = node;
  const widthText = node.busWidth > 1 ? `; ${node.busWidth}-bit bus` : "";
  return svgElement("g", { ...nodeAttributes(node, `node wiring ${node.gateKind}`),
    "aria-label": `${node.title || node.label}${widthText}`, "data-bus-width": node.busWidth }, [
    title(`${node.title || node.label}${widthText}`),
    svgElement("rect", { class: "node-shape", x: round(x), y: round(y), width: round(width), height: round(height), rx: 5 }),
    svgElement("text", { class: "gate-kind", x: round(x + width / 2), y: round(y + 18), "text-anchor": "middle" }, [svgText(node.title || node.label)]),
    ...createPortPrimitives(node)
  ]);
}

function withSelectionOutline(node) {
  // Reserve the selection stroke's bounds in the completed scene. Toggling
  // visibility then changes paint only, instead of relaying out SVG text when
  // the selected shape's stroke becomes wider.
  return svgElement(node.tag, node.attributes, node.children.flatMap((child) => {
    if (child.attributes?.class !== "node-shape") return [child.tag === "g" ? withSelectionOutline(child) : child];
    return [child, svgElement(child.tag, { ...child.attributes, class: "node-selection-outline",
      fill: "none", stroke: "var(--selected, #c2410c)", "stroke-width": 2.6,
      visibility: "hidden", "pointer-events": "none", "aria-hidden": "true" }, child.children)];
  }));
}

function createHubPrimitive(node) {
  return svgElement("g", nodeAttributes(node, "node hub"), [
    svgElement("title", {}, [svgText(`Fanout: ${node.label}`)]),
    svgElement("circle", {
      class: "node-shape",
      cx: round(node.x + node.width / 2),
      cy: round(node.y + node.height / 2),
      r: 5
    })
  ]);
}

function createPortPrimitive(node, portKind) {
  const x = round(node.x);
  const y = round(node.y);
  const width = round(node.width);
  const height = round(node.height);
  const isInput = portKind === "input" || portKind === "focus-input";
  const points = isInput
    ? `${x},${y} ${x + width - 14},${y} ${x + width},${y + height / 2} ${x + width - 14},${y + height} ${x},${y + height}`
    : `${x + 14},${y} ${x + width},${y} ${x + width},${y + height} ${x + 14},${y + height} ${x},${y + height / 2}`;
  const timingMetrics = node.timing?.metrics || (node.timing ? {
    at: node.timing.at,
    rt: node.timing.rt,
    slack: node.timing.slack,
    delay: node.timing.delay,
    slew: node.timing.slew
  } : null);
  const children = [];
  if (node.busWidth > 1) children.push(title(`${node.label}; ${node.busWidth}-bit bus`));
  if (node.boundaryDirection) {
    children.push(title(`${node.title || "Focused boundary"}: ${node.label}; hidden endpoint(s): ${node.hiddenEndpointCount || 0}`));
  }
  if (timingMetrics) {
    const values = Object.entries(timingMetrics)
      .filter(([, value]) => Number.isFinite(value))
      .map(([name, value]) => `${name} ${formatTimingValue(value)}`).join(", ");
    const edgeSuffix = node.timing?.edge ? ` (${node.timing.edge === "r" ? "rise" : "fall"})` : "";
    if (values) children.push(title(`${node.label}: ${values}${edgeSuffix}`));
  }
  const badgeLines = getTimingBadgeLines(node);
  const hasBadge = badgeLines.length > 0;
  const labelY = hasBadge ? round(y + height / 2 - 2) : round(y + height / 2 + 4);
  const badgeY = round(y + height / 2 + 8);
  const textX = round(isInput ? x + (width - 7) / 2 : x + (width + 7) / 2);

  children.push(
    svgElement("polygon", { class: "node-shape", points }),
    svgElement("text", {
      class: "node-label", x: textX, y: labelY, "text-anchor": "middle"
    }, [svgText(getLeafDisplayName(node.label))])
  );
  if (hasBadge) {
    children.push(svgElement("text", {
      class: "timing-badge timing-badge-port",
      x: textX,
      y: badgeY,
      "text-anchor": "middle"
    }, [svgText(badgeLines[0])]));
  }
  const portSlack = Number.isFinite(node.timing?.worstSlack) ? node.timing.worstSlack : node.timing?.slack;
  const threshold = Number.isFinite(node.timing?.slackThreshold) ? node.timing.slackThreshold : 0.0;
  const isCritical = typeof node.timing?.isCritical === "boolean"
    ? node.timing.isCritical
    : (Number.isFinite(portSlack) && portSlack < threshold);
  const timingClass = node.timing ? (isCritical ? " timing-critical" : " timing-annotated") : "";
  return svgElement("g", nodeAttributes(node, `node ${portKind}${timingClass}`), children);
}

function createSimplePrimitive(node, className) {
  const x = round(node.x);
  const y = round(node.y);
  const width = round(node.width);
  const height = round(node.height);
  return svgElement("g", nodeAttributes(node, `node ${className}`), [
    svgElement("rect", { class: "node-shape", x, y, width, height }),
    svgElement("text", {
      class: "node-label", x: x + width / 2, y: y + height / 2 + 4, "text-anchor": "middle"
    }, [svgText(getLeafDisplayName(node.label))])
  ]);
}

function createCellPrimitive(node, presentationPolicy) {
  const x = round(node.x);
  const y = round(node.y);
  const width = round(node.width);
  const height = round(node.height);
  const gateKind = node.gateKind || "blackbox";
  const timingClass = getTimingClass(node);
  const focusedClass = node.isActiveFocusedRoot
    ? " focused-root focused-root-active"
    : node.isFocusedRoot ? " focused-root" : "";
  const gateSymbolMode = presentationPolicy.gateSymbolMode;
  const symbolPolicy = resolvePositionedNetlistNodeSymbol(node, gateSymbolMode);
  const operator = createOperatorSymbolPrimitives({ node, gateSymbolMode, symbolPolicy });
  const useConventionalSymbol = symbolPolicy.shape === "gate";
  const symbolClass = useConventionalSymbol ? " gate-conventional" : "";
  const attributes = nodeAttributes(node, `node ${operator ? "operator" : gateKind} ${node.kind}${timingClass}${focusedClass}${symbolClass}`);
  if (operator) Object.assign(attributes, {
    "data-operator-family": operator.family, "data-operator-status": operator.status,
    "data-symbol-shape": operator.shape, "aria-label": operator.accessibleLabel
  });
  if (node.navigationTarget) {
    attributes["data-navigation-kind"] = node.navigationTarget.kind;
    attributes["data-navigation-id"] = node.navigationTarget.id;
  }
  const children = [];
  const navigationHint = node.navigationTarget?.kind === "unit"
    ? `double-click to open ${node.navigationTarget.id}` : "";
  const sourceTooltip = node.subtitle
    ? [`${node.subtitle}: ${node.label}`, node.metadataText, navigationHint].filter(Boolean).join("; ") : "";
  if (operator) {
    const timingBadge = createTimingBadge(node, x, y, width, height);
    children.push(title([operator.accessibleLabel, node.metadataText, navigationHint].filter(Boolean).join("; ")), operator.body,
      ...createPortPrimitives(node, { operatorShape: operator.shape, portLabels: operator.pinLabels }),
      ...operatorPresentationLabels(operator, node, timingBadge));
    if (timingBadge) children.push(timingBadge);
    return svgElement("g", attributes, children);
  }
  if (sourceTooltip) children.push(title(sourceTooltip));
  const outline = useConventionalSymbol ? conventionalGateOutline(node, x, y, width, height) : null;
  children.push(outline ? createConventionalGateShape(outline) : svgElement("rect", { class: "node-shape", x, y, width, height }));
  children.push(...createPortPrimitives(node, { outline }));
  const timingBadge = useConventionalSymbol ? null : createTimingBadge(node, x, y, width, height);
  if (timingBadge) children.push(timingBadge);
  const displayCore = node.kind === "cell" && gateKind !== "module" && node.namingInference?.status === "candidate"
    ? node.namingInference.core : null;
  const caption = node.hasExplicitTitle ? node.title : displayCore;
  const textFit = caption && caption.length * 8 > width - 18
    ? { textLength: Math.max(1, width - 18), lengthAdjust: "spacingAndGlyphs" } : {};
  if (useConventionalSymbol) {
    children.push(svgElement("text", {
      class: "gate-kind", x: x + width / 2, y: y + height / 2 + 4, "text-anchor": "middle", ...textFit
    }, [svgText(caption || gateKind.toUpperCase())]));
  } else children.push(
    svgElement("text", {
      class: "gate-kind", x: x + width / 2, y: y + 22, "text-anchor": "middle", ...textFit
    }, [svgText(caption || node.title || gateKind.toUpperCase())]),
    svgElement("text", {
      class: "node-label", x: x + width / 2, y: y + 42, "text-anchor": "middle"
    }, [svgText(getLeafDisplayName(node.label))])
  );
  if (!useConventionalSymbol && node.kind === "cell" && node.metadataText && getTimingBadgeLines(node).length === 0) {
    children.push(svgElement("text", {
      class: "node-meta", x: x + width / 2, y: y + height - 6, "text-anchor": "middle"
    }, [svgText(truncateText(node.metadataText, 34))]));
  }
  return svgElement("g", attributes, children);
}

function operatorPresentationLabels(operator, node, timingBadge) {
  const labels = [...operator.captions, ...operator.labels];
  const badgePosition = node.timing?.badgePosition || "bottom-right";
  if (!timingBadge || !badgePosition.startsWith("bottom")) return labels;
  const baselineAboveBadge = node.y + node.height - 12 * (timingBadge.children.length + 1);
  return labels.map(label => {
    const dffInstance = operator.pinLabels && label.attributes.class === "node-label";
    const widthSummary = label.attributes.class === "node-meta" && label.children?.[0]?.value === operator.widthLabel;
    if (!dffInstance && !widthSummary) return label;
    const baseline = dffInstance ? Math.max(operator.captions[0].attributes.y + 14, baselineAboveBadge) : baselineAboveBadge;
    return svgElement(label.tag, { ...label.attributes, y: round(Math.min(label.attributes.y, baseline)) }, label.children);
  });
}

function conventionalGateOutline(node, left, y, width, height) {
  const { gateKind } = node;
  let inset = Math.min(12, Math.max(5, width * 0.08), height / 4);
  // An Adjust resize can put the outer inputs closer to the top or bottom
  // than the nominal outline inset. Keep their horizontal entry rows on it.
  for (const port of node.ports || []) {
    if (port.direction === "output" || port.side === "top" || port.side === "bottom") continue;
    const pinY = round(node.y + port.y);
    const clearance = Math.min(pinY - y, y + height - pinY);
    if (clearance >= 0) inset = Math.min(inset, clearance);
  }
  const face = gateKind === "buf" || gateKind === "inv" ? "triangle"
    : gateKind === "and" || gateKind === "nand" ? "ellipse" : "curve";
  return { gateKind, face, width, left, right: left + width, top: y + inset, bottom: y + height - inset,
    mid: y + height / 2, shoulder: left + width * (face === "ellipse" ? 0.45 : 0.42), backControl: left + width * 0.18 };
}

function createConventionalGateShape({ gateKind, face, width, left, right, top, bottom, mid, shoulder, backControl }) {
  if (face === "triangle") {
    return svgElement("polygon", {
      class: "node-shape",
      points: `${left},${top} ${left},${bottom} ${right},${mid}`
    });
  }
  if (face === "ellipse") {
    const d = `M ${left} ${top} L ${shoulder} ${top} A ${(right - shoulder)} ${(bottom - top) / 2} 0 0 1 ${shoulder} ${bottom} L ${left} ${bottom} Z`;
    return svgElement("path", { class: "node-shape", d });
  }
  const d = `M ${left} ${top} Q ${backControl} ${mid} ${left} ${bottom} Q ${shoulder} ${bottom} ${right} ${mid} Q ${shoulder} ${top} ${left} ${top} Z`;
  const shape = svgElement("path", { class: "node-shape", d });
  if (gateKind !== "xor" && gateKind !== "xnor") return shape;
  const extraD = `M ${left - 7} ${top} Q ${left + width * 0.11} ${mid} ${left - 7} ${bottom}`;
  return svgElement("g", {}, [shape, svgElement("path", { class: "gate-extra-shape", d: extraD })]);
}

function createConventionalInputLead(outline, side, x, y) {
  // The route ends at the measured pin. Only this SVG lead spans the space
  // from that anchor to the first intersection with the drawn gate outline.
  const { face, width, left, right, top, bottom, mid, shoulder, backControl } = outline;
  const halfHeight = (bottom - top) / 2;
  if (!(width > 0) || !(halfHeight > 0) || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  let endX = x, endY = y;
  if (side === "top" || side === "bottom") {
    if (x < left || x > right) return null;
    const fraction = (x - left) / width;
    let rise;
    if (face === "triangle") rise = fraction;
    else if (face === "ellipse") {
      const offset = Math.max(0, x - shoulder) / (right - shoulder);
      rise = 1 - Math.sqrt(Math.max(0, 1 - offset * offset));
    } else {
      // Invert the front quadratic's x coordinate, then evaluate its y.
      const control = (shoulder - left) / width;
      const t = fraction / (control + Math.sqrt(control * control + (1 - 2 * control) * fraction));
      rise = t * t;
    }
    endY = side === "top" ? top + halfHeight * rise : bottom - halfHeight * rise;
    if (side === "top" ? endY <= y : endY >= y) return null;
  } else {
    if (y < top || y > bottom) return null;
    if (side === "right") {
      const relativeHeight = Math.abs(y - mid) / halfHeight;
      if (face === "triangle") endX = right - width * relativeHeight;
      else if (face === "ellipse") endX = shoulder + (right - shoulder) * Math.sqrt(Math.max(0, 1 - relativeHeight * relativeHeight));
      else {
        const t = Math.sqrt(Math.max(0, 1 - relativeHeight));
        endX = left + t * (2 * (shoulder - left) * (1 - t) + width * t);
      }
      if (endX >= x) return null;
    } else {
      const t = (y - top) / (bottom - top);
      endX = face === "curve" ? left + 2 * (backControl - left) * t * (1 - t) : left;
      if (endX <= x) return null;
    }
  }
  return svgElement("line", { class: "gate-port-lead", x1: x, y1: y, x2: endX, y2: endY });
}

function lookupPortTiming(pins, port) {
  if (!pins || typeof pins !== "object") {
    return { pinLabel: port.pin, timing: null };
  }
  const stripLeadingBackslash = (value) => String(value || "").replace(/^\\/, "");
  const exactKeys = [
    port.pin,
    port.rawPin,
    stripLeadingBackslash(port.pin),
    port.rawPin ? stripLeadingBackslash(port.rawPin) : null
  ].filter(Boolean);
  for (const key of exactKeys) {
    if (Object.hasOwn(pins, key) && pins[key]) {
      return { pinLabel: port.pin, timing: pins[key] };
    }
  }

  if (portSlotSuffix(port)) {
    return { pinLabel: port.pin, timing: null };
  }

  const base = stripLeadingBackslash(port.rawPin || port.pin).trim();
  if (!base) {
    return { pinLabel: port.pin, timing: null };
  }

  let bestKey = null;
  let bestTiming = null;
  for (const [key, value] of Object.entries(pins)) {
    if (!value || !key.startsWith(`${base}[`) || !/^\[\d+\]$/.test(key.slice(base.length))) {
      continue;
    }
    if (!bestTiming) {
      bestKey = key;
      bestTiming = value;
      continue;
    }
    const nextSlack = value.slack;
    const bestSlack = bestTiming.slack;
    const nextHasSlack = Number.isFinite(nextSlack);
    const bestHasSlack = Number.isFinite(bestSlack);
    if (
      (nextHasSlack && !bestHasSlack) ||
      (nextHasSlack && bestHasSlack && nextSlack < bestSlack) ||
      (nextHasSlack === bestHasSlack && (!nextHasSlack || nextSlack === bestSlack) && key.localeCompare(bestKey) < 0)
    ) {
      bestKey = key;
      bestTiming = value;
    }
  }
  if (bestTiming) {
    return { pinLabel: bestKey, timing: bestTiming };
  }
  return { pinLabel: port.pin, timing: null };
}

function portSlotSuffix(port) {
  if (!port.rawPin || port.pin === port.rawPin || port.pin === `\\${port.rawPin}`) return "";
  return String(port.pin || "").match(/\{\d+\}$/)?.[0] || "";
}

function createPortPrimitives(node, { outline, operatorShape, portLabels } = {}) {
  const ports = node.ports || [];
  const topPortCount = operatorShape === "trapezoid" ? ports.filter(port => port.side === "top").length : 0;
  return ports.flatMap((port) => {
    const px = round(node.x + port.x);
    const py = round(node.y + port.y);
    const isOutput = port.direction === "output";
    const vertical = port.side === "top" || port.side === "bottom";
    const labelX = vertical ? px : isOutput ? px - 6 : px + 6;
    const labelY = port.side === "top" ? py + (operatorShape === "trapezoid" ? 27 : 13)
      : port.side === "bottom" ? py - 7 : py + 3;
    const anchor = vertical ? "middle" : isOutput ? "end" : "start";
    const displayLabel = getPortDisplayLabel(port);
    const shortPin = portLabels?.get(port.rawPin ?? port.pin);
    const slot = shortPin ? portSlotSuffix(port) : "";
    const labelWidth = port.busWidth ?? (slot ? null : shortPin?.width);
    const visibleLabel = shortPin ? getPortDisplayLabel({ pin: shortPin.name + slot, busWidth: labelWidth }) : displayLabel;
    const fitTopLabel = topPortCount > 0 && port.side === "top";
    const labelSpace = Math.max(1, fitTopLabel ? node.width / (topPortCount + 1) - 7 : node.width / 2 - 12);
    const labelFit = (labelWidth > 1 || fitTopLabel) && visibleLabel.length * 5.5 > labelSpace
      ? { textLength: round(labelSpace), lengthAdjust: "spacingAndGlyphs" } : {};
    const { pinLabel, timing } = lookupPortTiming(node.timing?.pins, port);
    const threshold = Number.isFinite(node.timing?.slackThreshold) ? node.timing.slackThreshold : 0.0;
    const isCritical = typeof timing?.isCritical === "boolean"
      ? timing.isCritical
      : (timing && Number.isFinite(timing.slack) && timing.slack < threshold);
    const timingClass = timing ? (isCritical ? " pin-critical" : " pin-timing") : "";
    const widthText = port.busWidth > 1 ? `${displayLabel}; ${port.busWidth}-bit port` : operatorShape ? displayLabel : "";
    const markerChildren = [...(widthText ? [title(widthText)] : []), ...(timing ? [title(formatPinTimingTooltip(pinLabel, timing))] : [])];
    const markerAttributes = operatorShape ? { "data-pin": port.pin, "data-pin-side": port.side } : {};
    const marker = isOutput && node.outputBubble === true
      ? svgElement("circle", { class: `pin-bubble${timingClass}`, cx: round(px + 5), cy: py, r: 5, ...markerAttributes }, markerChildren)
      : svgElement("circle", { class: `pin-dot${timingClass}`, cx: px, cy: py, r: 2.4, ...markerAttributes }, markerChildren);
    if (operatorShape === "circle") return [marker];
    if (outline) {
      const lead = isOutput ? null : createConventionalInputLead(outline, port.side, px, py);
      return lead ? [lead, marker] : [marker];
    }
    return [marker, svgElement("text", {
      class: "pin-label", x: labelX, y: labelY, "text-anchor": anchor, ...labelFit
    }, [svgText(visibleLabel)])];
  });
}

function createTimingBadge(node, x, y, width, height) {
  const lines = getTimingBadgeLines(node);
  if (lines.length === 0) return null;
  const position = node.timing?.badgePosition || "bottom-right";
  const isLeft = position.endsWith("left");
  const isBottom = position.startsWith("bottom");
  const badgeX = round(isLeft ? x + 6 : x + width - 6);
  const badgeY = round(isBottom ? y + height - 8 - (lines.length - 1) * 11 : y + 14);
  return svgElement("text", {
    class: `timing-badge timing-badge-${position}`,
    x: badgeX,
    y: badgeY,
    "text-anchor": isLeft ? "start" : "end"
  }, lines.map((line, index) => svgElement("tspan", { x: badgeX, dy: index ? 11 : 0 }, [svgText(line)])));
}

function getTimingBadgeLines(node) {
  if (Array.isArray(node.timing?.badges)) {
    const isPort = node.kind === "input" || node.kind === "focus-input" || node.kind === "output" || node.kind === "focus-output";
    const byPin = new Map();
    for (const badge of node.timing.badges) {
      if (!byPin.has(badge.pin)) byPin.set(badge.pin, []);
      byPin.get(badge.pin).push(`${badge.metric} ${formatTimingValue(badge.value)}`);
    }
    return [...byPin].map(([pin, values]) => (isPort || pin === node.label ? values.join(" ") : `${pin} ${values.join(" ")}`));
  }
  if (node.timing?.badge) return [node.timing.badge.label];
  if (Number.isFinite(node.timing?.worstSlack)) return [formatTimingValue(node.timing.worstSlack)];
  return [];
}

function getTimingClass(node) {
  if (!node.timing) return "";
  const threshold = Number.isFinite(node.timing.slackThreshold) ? node.timing.slackThreshold : 0.0;
  const isCritical = typeof node.timing.isCritical === "boolean"
    ? node.timing.isCritical
    : (Number.isFinite(node.timing.worstSlack) && node.timing.worstSlack < threshold);
  return isCritical ? " timing-critical" : " timing-annotated";
}

function formatPinTimingTooltip(pinName, timing) {
  const parts = [
    `at ${formatTimingValue(timing.at)}`,
    `rt ${formatTimingValue(timing.rt)}`,
    `slack ${formatTimingValue(timing.slack)}`
  ];
  if (Number.isFinite(timing.delay)) parts.push(`delay ${formatTimingValue(timing.delay)}`);
  if (Number.isFinite(timing.slew)) parts.push(`slew ${formatTimingValue(timing.slew)}`);
  const edgeSuffix = timing.edge ? ` (${timing.edge === "r" ? "rise" : "fall"})` : "";
  return `${pinName}: ${parts.join(", ")}${edgeSuffix}`;
}

function nodeAttributes(node, className) {
  return { class: className, "data-node-id": node.id, "data-kind": node.kind, "data-label": node.label };
}

function title(value) { return svgElement("title", {}, [svgText(value)]); }
function round(value) { return Math.round(value * 10) / 10; }
function formatTimingValue(value) { return Number.isFinite(value) ? Number(value).toFixed(3) : "-"; }
function truncateText(value, maxLength) {
  const text = String(value || "");
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 3)}...`;
}
