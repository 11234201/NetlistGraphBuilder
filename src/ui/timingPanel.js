import {
  normalizeBadgeChoices,
  TIMING_BADGE_POSITIONS,
  TIMING_METRICS
} from "../timing/timingAnnotation.js";
import { escapeAttr, escapeHtml, formatNumber, renderDefinitionRows } from "./html.js";

const POSITION_LABELS = {
  "bottom-right": "Bottom right",
  "top-right": "Top right",
  "bottom-left": "Bottom left",
  "top-left": "Top left"
};

export function renderTimingPanel(node, choices, missingDetails = null) {
  if (!node?.timing) {
    return missingDetails ? renderMissingTiming(missingDetails) : "";
  }
  const pinsMap = getNormalizedNodePins(node);
  const pinList = Object.values(pinsMap).sort((left, right) =>
    String(left.pin).localeCompare(String(right.pin))
  );
  const hasDelay = pinList.some((pin) => Number.isFinite(pin.delay));
  const hasSlew = pinList.some((pin) => Number.isFinite(pin.slew));
  const hasEdge = pinList.some((pin) => Boolean(pin.edge));
  const unit = node.timing.unit === "ps" ? "ps" : "ns";

  const headerCols = [
    "<th>Pin</th>",
    `<th>AT (${unit})</th>`,
    `<th>RT (${unit})</th>`,
    `<th>Slack (${unit})</th>`,
    hasDelay ? `<th>Delay (${unit})</th>` : "",
    hasSlew ? `<th>Slew (${unit})</th>` : "",
    hasEdge ? "<th>Edge</th>" : ""
  ].join("");

  const rows = pinList
    .map((pin) => {
      const cells = [
        `<td><span class="timing-pin-name" title="${escapeAttr(pin.pin)}">${escapeHtml(pin.pin)}</span></td>`,
        renderTimingChoiceCell(pin, "at", choices),
        renderTimingChoiceCell(pin, "rt", choices),
        renderTimingChoiceCell(pin, "slack", choices),
        hasDelay ? renderTimingChoiceCell(pin, "delay", choices) : "",
        hasSlew ? renderTimingChoiceCell(pin, "slew", choices) : "",
        hasEdge ? `<td>${escapeHtml(pin.edge || "-")}</td>` : ""
      ].join("");
      return `<tr>${cells}</tr>`;
    })
    .join("");

  const summaryRows = [
    ["Worst pin", node.timing.worstPin || "-"],
    ["Worst slack", Number.isFinite(node.timing.worstSlack)
      ? `${node.timing.isCritical ? "! " : ""}${formatNumber(node.timing.worstSlack)} ${unit}` : "-"],
    [`Badges (${unit})`, node.timing.badges?.map((badge) => badge.label).join("; ") || "-"]
  ];
  if (node.timing.sourceKind === "net" && node.timing.sourceNet) {
    summaryRows.push(["Source net", node.timing.sourceNet]);
  }

  return `<section class="timing-list" data-inspector-section="timing" aria-label="Timing">
    <dl class="stats-list">${renderDefinitionRows(summaryRows)}</dl>
    <p class="help-text">Checked values are badges on this object. The global Timing metric also filters the visible badges.</p>
    <div class="timing-table-wrap" tabindex="0" role="region" aria-label="Pin timing table"><table class="timing-table">
      <thead><tr>${headerCols}</tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    ${renderBadgePosition(node.timing.badgePosition)}
    <button id="resetTimingBadgeButton" class="mini-button" type="button">Default badges</button>
  </section>`;
}

function renderMissingTiming(details) {
  const rows = [["Cell", details.instance], ["Module", details.targetModule], ["Selected points in module", details.scopedRecordCount]];
  if (details.fileName) rows.push(["Report", details.fileName]);
  if (details.occurrencePath) rows.push(["Instance path", [details.occurrenceRoot, details.occurrencePath].filter(Boolean).join("/")]);
  if (details.occurrenceExamples?.length) rows.push(["Matching module instances", details.occurrenceExamples.join(", ")]);
  if (details.hierarchyDepthLimitReached || details.hierarchyVisitLimitReached) rows.push(["Hierarchy search", "Search limit reached"]);
  const reasons = {
    "ambiguous-module-occurrence": "Multiple module instances matched. Open the intended instance to inspect its timing.",
    "no-applicable-records": "No report points passed the scope and path filters for this module instance.",
    "no-resolved-point": "No timing point resolved to this cell."
  };
  const evidence = Object.entries(details.evidence).map(([reason, item]) => {
    const fields = [["Reason", reason], ["Count", item.count], ["Point", item.point], ["Report scope", item.scope || "(unscoped)"]];
    if (item.fileName) fields.push(["File", item.fileName]);
    if (item.line != null) fields.push(["Line", item.line]);
    if (item.field) fields.push(["Field", item.field]);
    if (item.paths?.length) fields.push(["Candidate paths", item.paths.join(", ")]);
    if (item.candidates?.length) fields.push(["Tried names", item.candidates.join(", ")]);
    if (item.childBoundary) fields.push(["Child instance in path", item.childBoundary]);
    if (item.expectedPrefix) fields.push(["Expected prefix", item.expectedPrefix]);
    return `<dl class="stats-list">${renderDefinitionRows(fields)}</dl>`;
  });
  return `<section class="timing-list" data-inspector-section="timing" aria-label="Timing">
    <p>${escapeHtml(reasons[details.outcome])}</p><dl class="stats-list">${renderDefinitionRows(rows)}</dl>
    ${evidence.length ? "<h4>Report evidence for this instance name</h4>" + evidence.join("") : ""}
    <button type="button" class="mini-button" data-log-cell-timing>Log cell timing details</button></section>`;
}

export function renderNetTimingPanel(netTiming) {
  if (!netTiming) {
    return "";
  }
  const rows = [
    ["Timing source", netTiming.driverPin || "Net root"],
    ["Unit", netTiming.unit || "ns"],
    ["AT", formatNumber(netTiming.at)],
    ["RT", formatNumber(netTiming.rt)],
    ["Slack", formatNumber(netTiming.slack)]
  ];
  if (Number.isFinite(netTiming.delay)) rows.push(["Delay", formatNumber(netTiming.delay)]);
  if (Number.isFinite(netTiming.slew)) rows.push(["Slew", formatNumber(netTiming.slew)]);
  if (netTiming.edge) rows.push(["Edge", netTiming.edge]);

  return `<section class="timing-list" data-inspector-section="timing" aria-label="Timing">
    <dl class="stats-list">${renderDefinitionRows(rows)}</dl>
  </section>`;
}

export function getTimingBadgeChoices(node, badgeChoices, instance) {
  if (instance && Object.hasOwn(badgeChoices, instance)) {
    return normalizeBadgeChoices(badgeChoices[instance]);
  }
  return (node?.timing?.badges || []).map(({ pin, metric }) => ({ pin, metric }));
}

export function updateTimingBadgeChoices(choices, pin, metric, checked) {
  if (!TIMING_METRICS.includes(metric)) {
    return choices;
  }
  const next = normalizeBadgeChoices(choices).filter(
    (choice) => choice.pin !== pin || choice.metric !== metric
  );
  if (checked) {
    next.push({ pin, metric });
  }
  return next;
}

export function bindTimingPanel(container, handlers) {
  container.querySelector("[data-log-cell-timing]")?.addEventListener("click", () => handlers.onLogCellTiming?.());
  container.querySelector("#timingBadgePositionSelect")?.addEventListener("change", (event) => {
    handlers.onPositionChange?.(event.target.value);
  });

  for (const input of container.querySelectorAll("[data-timing-pin]")) {
    input.addEventListener("change", () => {
      handlers.onBadgeToggle?.(
        input.dataset.timingPin,
        input.dataset.timingMetric,
        input.checked
      );
    });
  }

  container.querySelector("#resetTimingBadgeButton")?.addEventListener("click", () => {
    handlers.onReset?.();
  });
}

export function isTimingBadgePosition(value) {
  return TIMING_BADGE_POSITIONS.includes(value);
}

export function getNormalizedNodePins(node) {
  if (node.timing?.pins && typeof node.timing.pins === "object") {
    return node.timing.pins;
  }
  const fallbackPin = node.ref?.displayName || node.ref?.name || node.label || "port";
  return {
    [fallbackPin]: {
      pin: fallbackPin,
      at: node.timing?.at ?? null,
      rt: node.timing?.rt ?? null,
      slack: node.timing?.slack ?? node.timing?.worstSlack ?? null,
      delay: node.timing?.delay ?? null,
      slew: node.timing?.slew ?? null,
      edge: node.timing?.edge ?? null
    }
  };
}

function renderTimingChoiceCell(pin, metric, choices) {
  const critical = metric === "slack" && pin.isCritical;
  const checked = choices.some((choice) => choice.pin === pin.pin && choice.metric === metric)
    ? " checked"
    : "";
  return `<td><label class="timing-choice">
    <input type="checkbox" data-timing-pin="${escapeAttr(pin.pin)}" data-timing-metric="${metric}"${checked} aria-label="Show ${escapeAttr(pin.pin)} ${metric.toUpperCase()} badge">
    <span${critical ? ' class="timing-violation"' : ""}>${critical ? "! " : ""}${formatNumber(pin[metric])}</span>
  </label></td>`;
}

function renderBadgePosition(position = "bottom-right") {
  return `<label class="timing-position-control">
    <span>Badge position</span>
    <select id="timingBadgePositionSelect">
      ${TIMING_BADGE_POSITIONS
        .map((value) => `<option value="${value}"${position === value ? " selected" : ""}>${POSITION_LABELS[value]}</option>`)
        .join("")}
    </select>
  </label>`;
}
