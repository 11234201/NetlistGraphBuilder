/**
 * Monotonic guard for progressive DOM rendering. Computation jobs have their
 * own session/source revision checks; this token only answers whether a
 * render completion is still allowed to touch its mount.
 */
export function createRenderGeneration() {
  let revision = 0;
  let controller = new AbortController();

  function begin() {
    const previous = controller;
    revision += 1;
    controller = new AbortController();
    const request = capture(revision);
    previous.abort();
    return request;
  }

  function current() {
    return capture(revision);
  }

  function capture(expectedRevision) {
    return Object.freeze({
      id: expectedRevision,
      signal: controller.signal,
      isCurrent: () => expectedRevision === revision,
      guard: (callback) => (...args) => expectedRevision === revision ? callback(...args) : undefined
    });
  }

  return Object.freeze({ begin, current });
}
