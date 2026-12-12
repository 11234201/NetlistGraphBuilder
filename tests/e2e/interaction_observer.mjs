// Test-only browser instrumentation. It observes events and DOM identity without
// reading geometry or changing application state in the measurement window.
export function installInteractionObserver() {
  let active = null, lastFrame = performance.now();
  const state = window.__interaction = { samples: [], heapPeakBytes: null,
    get recoveryComplete() { return Boolean(active?.recoveries.some((entry) => entry.inputTime === active.lastInput)); },
    begin(kind) {
    state.samples = [];
    const host = window.__canvasBaseline?.readViewportHost?.();
    active = { kind, started: performance.now(), frames: [], longTasks: [], firstInput: null, lastInput: null,
      saves: [], inputTimes: [], recoveries: [], workerCalls: 0, svgReplacements: 0, themeProbes: 0, transformChanges: 0,
      mountedRoot: document.querySelector("#schematicMount > :is(svg,.schematic-canvas-host)"),
      canvasHost: host?.backend === "canvas" ? host : null, lastTransform: host?.getTransform() };
  }, end() {
    const result = active; active = null;
    const inside = (time) => time >= result.firstInput && time <= result.lastInput;
    return { selections: state.samples, frames: result.frames.filter(([time]) => inside(time)).map(([, delta]) => delta),
      longTasks: result.longTasks.filter((entry) => inside(entry.startTime)),
      savesDuringGesture: result.saves.filter((save) => save.active).length, savesTotal: result.saves.length,
      savesBetweenInputs: result.saves.filter((save) => inside(save.time)).length,
      saves: result.saves,
      recoveries: result.recoveries,
      inputCount: result.inputTimes.length,
      maximumInputGapMs: Math.max(0, ...result.inputTimes.slice(1).map((time, i) => time - result.inputTimes[i])),
      workerCalls: result.workerCalls, svgReplacements: result.svgReplacements, themeProbes: result.themeProbes,
      transformChanges: result.transformChanges,
      activeMs: result.lastInput - result.firstInput };
  } };
  function frame(time) {
    if (active) active.frames.push([time, time - lastFrame]);
    if (active?.canvasHost && (active.kind === "pan" || active.kind === "zoom")) {
      const current = active.canvasHost.getTransform(), previous = active.lastTransform;
      if (current.x !== previous.x || current.y !== previous.y || current.scale !== previous.scale) active.transformChanges++;
      active.lastTransform = current;
    }
    if (window.__canvasBaseline && performance.memory) {
      state.heapPeakBytes = Math.max(state.heapPeakBytes || 0, performance.memory.usedJSHeapSize);
    }
    lastFrame = time;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  if (PerformanceObserver.supportedEntryTypes.includes("longtask")) new PerformanceObserver((list) => {
    if (active) active.longTasks.push(...list.getEntries().map(({ startTime, duration }) => ({ startTime, duration })));
  }).observe({ type: "longtask" });
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (...args) {
    if (active) active.saves.push({ time: performance.now(), key: args[0], active: document.querySelector("#canvas")?.matches(".is-panning,.is-view-interacting"), stack: new Error().stack });
    return setItem.apply(this, args);
  };
  const NativeWorker = Worker;
  window.Worker = new Proxy(NativeWorker, { construct(target, args) {
    const worker = Reflect.construct(target, args), post = worker.postMessage.bind(worker);
    worker.postMessage = (...values) => { if (active) active.workerCalls++; return post(...values); };
    return worker;
  } });
  document.addEventListener("DOMContentLoaded", () => {
    const mount = document.querySelector("#schematicMount");
    const canvas = document.querySelector("#canvas");
    if (!mount || !canvas) return;
    new MutationObserver((records) => {
      if (!active) return;
      for (const record of records) {
        if (record.target === mount && record.type === "childList") {
          // A newly visible detail level may ask canvas_theme_tokens for a
          // previously unused CSS style. Count those transient probes separately
          // while still detecting removal and reinsertion of the same host.
          const nodes = [...record.addedNodes, ...record.removedNodes];
          if (nodes.every(node => node !== active.mountedRoot &&
              node.matches?.('svg.schematic-svg[aria-hidden="true"]') &&
              node.style.width === "0px" && node.style.height === "0px" && !node.isConnected)) {
            active.themeProbes += record.addedNodes.length;
          } else active.svgReplacements++;
        }
        if (record.target.classList?.contains("schematic-content") && record.attributeName === "transform") active.transformChanges++;
      }
    }).observe(mount, { childList: true, subtree: true, attributes: true, attributeFilter: ["transform"] });
    let interacting = false;
    new MutationObserver(() => {
      const next = canvas.matches(".is-panning,.is-view-interacting");
      if (interacting && !next && active && active.kind !== "select") {
        const operation = active, start = performance.now(), inputTime = active.lastInput;
        const afterPaint = () => {
          if (operation !== active || operation.lastInput !== inputTime || canvas.matches(".is-panning,.is-view-interacting")) return;
          if (operation.canvasHost?.inspect?.().painting) { requestAnimationFrame(afterPaint); return; }
          operation.recoveries.push({ inputTime, paintProxyMs: performance.now() - start, fromLastInputMs: performance.now() - inputTime });
        };
        requestAnimationFrame(() => requestAnimationFrame(afterPaint));
      }
      interacting = next;
    }).observe(canvas, { attributes: true, attributeFilter: ["class"] });
  });
  for (const type of ["pointerdown", "pointermove", "pointerup", "wheel"]) document.addEventListener(type, (event) => {
    if (!active || !event.target.closest("#canvas")) return;
    const selecting = active.kind === "select" || active.kind === "select-net";
    const isInput = selecting ? type === "pointerdown" : active.kind === "zoom" ? type === "wheel" : type !== "wheel" && (event.buttons || type === "pointerup");
    if (!isInput) return;
    const start = performance.now();
    active.firstInput ??= start; active.lastInput = start;
    active.inputTimes.push(start);
    if (!selecting) return;
    const net = active.kind === "select-net";
    const operation = active;
    const hit = operation.canvasHost?.hitTest(event.clientX, event.clientY);
    const target = operation.canvasHost ? null : event.target.closest(net ? ".edge[data-net]" : "[data-node-id], [data-aig-node]");
    const id = net ? hit?.netName || target?.dataset.net : hit?.nodeId || target?.dataset.nodeId || target?.dataset.aigNode;
    if (!id) return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (active !== operation) return;
      const identity = document.querySelector("[data-inspector-summary]")?.dataset.selectionIdentity;
      const aigIdentity = document.querySelector("[data-aig-inspected-id]")?.dataset.aigInspectedId;
      const selected = operation.canvasHost?.inspect?.().selection;
      const highlighted = operation.canvasHost ? (net ? selected?.netName === id : Boolean(selected?.nodeIds?.includes(id))) :
        target.classList.contains("is-selected") || target.querySelector('.aig-selection-halo[visibility="visible"]') !== null;
      let details = aigIdentity === id;
      if (identity) { try { details ||= JSON.parse(identity).includes(id); } catch {} }
      state.samples.push({ id, ms: performance.now() - start, highlighted, details });
    }));
  }, true);
}
