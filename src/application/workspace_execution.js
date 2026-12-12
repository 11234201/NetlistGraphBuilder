// Shared scheduling policy for Single and Compare. Callers supply scoped jobs
// and presentation callbacks; this boundary owns sync/async and stale commits.
export function createWorkspaceExecution({ jobs, artifacts }) {
  return Object.freeze({
    execute({ provider, tasks, signal, preparePresentation, onProgress, onStarted = () => {}, onCommit, onError, onSettled = () => {} }) {
      const executions = [];
      let active = true;
      const cancel = () => {
        if (!active) return;
        active = false;
        signal?.removeEventListener("abort", abort);
        for (const execution of executions) execution?.cancel?.();
      };
      const abort = () => {
        if (!active) return;
        cancel();
        onSettled([{ status: "cancelled" }]);
      };
      const fail = (error, stage = "layout") => {
        if (!active) return;
        cancel();
        onError(error, stage);
      };
      const commit = (results, presentation) => {
        if (!active) return;
        signal?.removeEventListener("abort", abort);
        if (results.every((result) => result.status === "committed")) {
          try { onCommit(results, presentation); }
          catch (error) { fail(error, "render"); return; }
        }
        onSettled(results);
      };
      const finish = preparePresentation ? async (results) => {
        if (!active) return;
        if (!results.every((result) => result.status === "prepared")) { abort(); return; }
        let presentation;
        try {
          presentation = await preparePresentation(results);
          if (!active || !results.every((result) => jobs.isCurrent(result.context))) {
            presentation?.discard?.();
            if (active) abort();
            return;
          }
          if (!presentation) { abort(); return; }
          // Install all prepared views before publishing any artifact or query.
          if (presentation.install && !presentation.install()) { abort(); return; }
        } catch (error) { fail(error, "render"); return; }
        commit(results.map((result) => result.publish()), presentation);
      } : commit;
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener("abort", abort, { once: true });
      try {
        const asynchronous = provider.executionMode === "async";
        for (const task of tasks) {
          if (!active) break;
          const session = task.beginComputation();
          const previousArtifact = preparePresentation ? artifacts?.get(session.sessionId, task.kind)?.value : null;
          const request = { sessionId: session.sessionId, kind: task.kind,
            onProgress(value, context) {
              if (!active || signal?.aborted) return;
              try { onProgress?.(task.side ? { ...value, side: task.side } : value, context); }
              catch { /* A progress observer cannot fail a layout. */ }
            },
            run: (context) => task.run(context, previousArtifact), prepareOnly: Boolean(preparePresentation) };
          const execution = asynchronous ? jobs.start(request) : jobs.runSync(request);
          executions.push(execution);
          // A later task may fail during startup before Promise.all is attached.
          if (asynchronous) execution.promise.catch(() => {});
          if (!active) execution?.cancel?.();
        }
        if (!active) return;
        if (asynchronous) {
          const completion = Promise.all(executions.map((execution) => execution.promise));
          const handled = completion.then(finish).catch(fail);
          try { onStarted(executions); } catch (error) { fail(error); }
          return handled;
        }
        if (preparePresentation) return finish(executions).catch(fail);
        commit(executions);
      } catch (error) { fail(error); }
    }
  });
}
