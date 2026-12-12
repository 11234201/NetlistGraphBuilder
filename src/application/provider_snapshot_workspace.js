// Snapshot candidates use temporary canonical sessions. Publish their pure
// artifacts before replacing the visible Compare sessions in the UI transaction.
export function prepareProviderSnapshotWorkspace({ execution, provider, tasks, signal, onProgress, isCurrent = () => true }) {
  return new Promise((resolve, reject) => {
    const cancelled = () => reject(Object.assign(new Error("Snapshot workspace was cancelled"), { name: "AbortError", code: "CANCELLED" }));
    execution.execute({ provider, tasks, signal, onProgress,
      onCommit(results) { if (isCurrent()) resolve(results); else cancelled(); },
      onSettled(results) { if (results.some(result => result.status !== "committed")) cancelled(); },
      onError: reject });
  });
}
