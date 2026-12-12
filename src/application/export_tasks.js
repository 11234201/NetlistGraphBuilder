import { createStandaloneSvg } from "../render/svgExport.js";
import { createProgressiveSvgSceneRenderPlan, renderSvgScene } from "../render/svg_scene_renderer.js";
import { runCooperativeTask } from "./cooperative_task.js";

// Exports own the committed snapshot acquired by build(), independently of
// foreground navigation. A later export supersedes the pending download.
export function runExportTask({ activity, signal, operation, title, targetId, context, capture, build, commit, fail }) {
  if (!activity) {
    try {
      if (signal?.aborted) throw cancelled();
      const value = build();
      if (signal?.aborted) throw cancelled();
      return commit(value);
    }
    catch (error) {
      if (capture) throw error;
      if (!signal?.aborted) fail(error, context);
      return;
    }
  }
  const task = activity.begin({ channel: "export", operation, title, targetId, signal, context });
  return run();

  async function run() {
    try {
      if (!task.isCurrent()) throw cancelled();
      const value = await build(task);
      task.update({ phase: "save", detail: capture ? "Preparing response" : "Saving file" });
      if (!task.isCurrent()) throw cancelled();
      return commit(value);
    } catch (error) {
      if (task.signal.aborted) {
        if (capture) throw cancelled();
        return;
      }
      if (capture) throw error; // The remote command owns its diagnostic.
      fail(error, { ...context, activityId: task.activityId, phase: task.read().phase });
    } finally { task.finish(); }
  }
}

function cancelled() {
  return Object.assign(new Error("Export cancelled"), { name: "AbortError" });
}

export function exportSvg({ prepare, ...options }) {
  return runExportTask({ ...options, operation: "export.svg", title: "Exporting SVG", targetId: "exportSvgButton",
    build(task) {
      const { scene, path, scope, display } = prepare();
      const finish = markup => {
        if (task?.signal.aborted) throw cancelled();
        return createStandaloneSvg(markup, path, scope, display);
      };
      if (!task) return finish(renderSvgScene(scene));
      return serializeSvgParts(scene, task).then(parts => {
        task.update({ phase: "svg", detail: "Assembling SVG" });
        if (task.signal.aborted) throw cancelled();
        return finish(parts.join(""));
      });
    }
  });
}

// Use the same lazy primitive readers as the final viewport, including
// labels, physical segments and the selection captured at export start.
export async function serializeSvgParts(scene, task) {
  const plan = createProgressiveSvgSceneRenderPlan(scene);
  const parts = [plan.openSvg];
  await append("edges", "Serializing edges", plan.edgeCount, plan.renderEdges);
  parts.push(plan.betweenGroups);
  await append("nodes", "Serializing nodes", plan.nodeCount, plan.renderNodes);
  if (task.signal.aborted) throw cancelled();
  parts.push(plan.closeSvg);
  return parts;

  async function append(phase, detail, total, render) {
    if (!total) return;
    task.update({ phase, detail, completed: 0, total });
    if (task.signal.aborted) throw cancelled();
    function* batches() {
      for (let start = 0; start < total; start += 8) {
        const completed = Math.min(start + 8, total);
        parts.push(render(start, completed).join(""));
        yield { phase, detail, completed, total };
      }
    }
    await runCooperativeTask(batches(), {
      signal: task.signal, onProgress: task.update, yieldControl: () => yieldForExport(task.signal)
    });
    task.update({ phase, detail, completed: total, total });
  }
}

// Timer throttling in an inactive tab must not hold a cancelled remote
// command or keep the accumulated strings alive until the tab is visible.
export function yieldForExport(signal) {
  if (signal.aborted) throw cancelled();
  return new Promise(resolve => {
    const timer = setTimeout(resume, 0);
    signal.addEventListener("abort", resume, { once: true });
    function resume() {
      clearTimeout(timer);
      signal.removeEventListener("abort", resume);
      resolve();
    }
  });
}
