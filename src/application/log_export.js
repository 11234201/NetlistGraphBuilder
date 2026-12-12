import { runExportTask, yieldForExport } from "./export_tasks.js";
import { runCooperativeTask } from "./cooperative_task.js";

export function exportProcessLog(activity, { log, filters, capture, signal, commit, fail }) {
  return runExportTask({
    activity, signal, operation: "export.log", title: "Exporting Process Log", targetId: "exportProcessLogButton",
    capture, context: { filters }, fail,
    build(task) {
      const { total, read } = log.jsonLineReader(filters);
      if (!task) return { text: log.toJsonLines(filters), count: total };
      function* serialize() {
        const lines = [];
        for (let index = 0; index < total; index++) {
          lines.push(read(index));
          yield { phase: "jsonl", detail: "Serializing entries", completed: index + 1, total };
        }
        return { text: lines.join("\n"), count: total };
      }
      task.update({ phase: "jsonl", detail: "Serializing entries", completed: 0, total });
      return runCooperativeTask(serialize(), { signal: task.signal, onProgress: task.update,
        yieldControl: () => yieldForExport(task.signal) });
    },
    commit: ({ text, count }) => commit(text, count)
  });
}
