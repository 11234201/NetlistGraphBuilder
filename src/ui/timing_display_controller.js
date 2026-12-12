import { normalizeTimingDisplayPolicy as normalizePolicy } from "../timing/timing_badges.js";

const ALL_BASIC_METRICS = Object.freeze(["at", "rt", "slack"]);

export function createTimingDisplayController({ elements, getPolicy, onCommit }) {
  if (typeof getPolicy !== "function" || typeof onCommit !== "function") {
    throw new Error("Timing display controller requires query and command ports");
  }
  function read() {
    const val = elements.metricSelect?.value || "slack";
    const raw = elements.thresholdInput?.value;
    const current = getPolicy();
    const confirm = raw !== undefined && raw !== "" && Number.isFinite(Number(raw));
    const policy = normalizeTimingDisplayPolicy({
      metrics: val === "all" ? ALL_BASIC_METRICS : [val],
      threshold: confirm ? Number(raw) : current?.threshold
    });
    return !confirm && Number.isFinite(current?.pendingThreshold)
      ? Object.freeze({ ...policy, pendingThreshold: current.pendingThreshold }) : policy;
  }
  function commit() {
    const policy = read();
    onCommit(policy);
    sync(policy);
    return policy;
  }
  function sync(value = getPolicy()) {
    const policy = normalizeTimingDisplayPolicy(value);
    if (elements.metricSelect) {
      if (!policy.metrics || policy.metrics.length === 0) {
        elements.metricSelect.value = "none";
      } else if (policy.metrics.length >= ALL_BASIC_METRICS.length) {
        elements.metricSelect.value = "all";
      } else {
        elements.metricSelect.value = policy.metrics[0];
      }
    }
    if (elements.thresholdInput) {
      const pending = Number.isFinite(value?.pendingThreshold);
      elements.thresholdInput.value = pending ? "" : String(policy.threshold);
      elements.thresholdInput.placeholder = pending ? "0" : "";
      const note = elements.thresholdInput.ownerDocument?.getElementById("timingThresholdNotice");
      if (note) {
        note.hidden = !pending;
        note.textContent = pending
          ? `Old threshold ${value.pendingThreshold} has no confirmed unit. Using 0 ns. Enter a value in ns to confirm.` : "";
      }
    }
  }
  elements.metricSelect?.addEventListener("change", commit);
  elements.thresholdInput?.addEventListener("change", commit);
  return Object.freeze({ read, commit, sync });
}

export function normalizeTimingDisplayPolicy(value = {}) {
  const { metrics, threshold } = normalizePolicy(value);
  return Object.freeze({ metrics: Object.freeze(metrics), threshold });
}
