export async function profileListFilters({ page }) {
  const samples = await page.evaluate(async () => {
    const { mountContinuousList } = await import("/src/ui/continuous_list.js");
    const { createMappingComparePanel } = await import("/src/ui/mapping_compare_panel.js");
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const stats = values => {
      const sorted = values.slice().sort((a, b) => a - b);
      return [0.5, 0.95, 1].map(p => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2)));
    };
    function settled(host) {
      if (!host.hasAttribute("aria-busy")) return Promise.resolve(performance.now());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { observer.disconnect(); reject(new Error("List filter stalled")); }, 5000);
        const observer = new MutationObserver(() => {
          if (host.hasAttribute("aria-busy")) return;
          observer.disconnect();
          clearTimeout(timer);
          resolve(performance.now());
        });
        observer.observe(host, { attributes: true, attributeFilter: ["aria-busy"] });
      });
    }
    async function probe(kind, count) {
      const trials = [], logs = [], long = [];
      const observer = new PerformanceObserver(list => long.push(...list.getEntries().map(t => [t.startTime, t.duration])));
      observer.observe({ type: "longtask" });
      const root = document.body.appendChild(document.createElement("div"));
      const name = i => "P" + String(i).padStart(5, "0");
      const fail = e => logs.push(String(e?.error?.message || e?.message || e));
      let view, input, host, panel, scope, reads = 0;
      function instrument(container, options) {
        host = container;
        view = mountContinuousList(host, { ...options, textAt(i) { reads++; return options.textAt(i); } });
        input = host.querySelector("[data-list-filter]");
        return view;
      }
      if (kind === "pins") {
        root.style.cssText = "position:fixed;inset:10px auto auto 10px;width:300px;height:370px;overflow:auto;background:white;z-index:5000";
        instrument(root.appendChild(document.createElement("div")), {
          count, label: "Pins", scrollRoot: root, estimate: 30,
          renderRow: i => "<button>Pin " + name(i) + "</button>", textAt: i => "Pin " + name(i), onError: fail
        });
      } else {
        const rows = Array.from({ length: count }, (_, i) => {
          const id = "core/subsystem/regs/" + name(i);
          const ref = Object.freeze({ canonicalId: id, displayName: id });
          return Object.freeze({ change: "rewired", id: "provider:id_" + i, from: Object.freeze([ref]), to: Object.freeze([ref]) });
        });
        panel = createMappingComparePanel({ parent: root, mountList: instrument, onFocus: () => {}, onFailure: fail });
        scope = revision => ({ mapping: { source: "provider", from: { sourceRevision: 1 },
          to: { sourceRevision: revision }, changes: { rewired: rows } } });
        panel.render(scope(2));
        panel.toggle.click();
      }
      await frame(); await frame();
      if (!input?.getBoundingClientRect().width) throw new Error("Filter missing");
      const target = name(count - 1);
      const sequence = [...Array.from(target, (_, i) => target.slice(0, i + 1)), target.slice(0, -1), ""];
      function enter(query) {
        input.value = query;
        const start = performance.now();
        input.dispatchEvent(new InputEvent("input", { bubbles: true }));
        return { query, start, sync: performance.now() - start };
      }
      for (let run = 0; run < 5; run++) {
        for (const query of sequence) {
          await delay(4);
          const before = reads;
          const sample = enter(query);
          const [end, next] = await Promise.all([settled(host), frame().then(() => performance.now())]);
          const expected = Math.min(count, 10 ** (target.length - query.length));
          if ((view.order?.length ?? count) !== expected) throw new Error("Incorrect result for " + query);
          if (run) trials.push({ ...sample, end, next: next - sample.start, reads: reads - before });
        }
      }
      await delay(60);
      const changes = trials.filter(sample => sample.query);
      const overlaps = long.filter(([t, ms]) => changes.some(s => s.start < t + ms && t < s.end));
      let swap;
      if (panel) {
        const old = input, before = reads;
        enter(target);
        panel.render(scope(3));
        await frame(); await frame();
        swap = { detached: !old.isConnected, query: input.value, count: view.order?.length ?? count, reads: reads - before };
      }
      await delay(5);
      const start = performance.now(), before = reads;
      for (const query of sequence.slice(0, -2)) enter(query);
      const sync = performance.now() - start;
      const end = await settled(host);
      const burst = { sync: +sync.toFixed(2), ready: +(end - start).toFixed(2), reads: reads - before, rows: view.order?.length };
      observer.disconnect();
      panel?.dispose(); view.destroy(); root.remove();
      await frame();
      return { kind, count, samples: changes.length, reads: trials.slice(0, sequence.length).map(sample => sample.reads),
        sync: stats(changes.map(t => t.sync)), nextFrame: stats(changes.map(t => t.next)),
        ready: stats(changes.map(t => t.end - t.start)), longTasks: overlaps.length,
        maxLongTask: Math.max(0, ...overlaps.map(t => t[1])), burst, swap, logs };
    }
    const out = [];
    for (const kind of ["pins", "mapping"]) for (const count of [10000, 100000]) out.push(await probe(kind, count));
    return out;
  });
  console.log("List filters", page.context().browser().version(), "ms [median,p95,max]", JSON.stringify(samples));
  return samples;
}
