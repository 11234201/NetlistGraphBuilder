// Intercept the request on either a new or a reused workspace Worker.
// Retain the original listener to simulate delivery after termination.
export async function injectElkFailure(page, { message, cause, code }) {
  await page.evaluate(async ({ message, cause, code }) => {
    const { serializeWorkerError } = await import("/src/foundation/worker_error.js");
    const send = Worker.prototype.postMessage;
    const injection = window.elkInjection = { next: "delay", releases: [] };
    class TestElk {
      static layout() {
        return Object.assign(new Error(message, { cause: new Error(cause) }), { code });
      }
    }
    Worker.prototype.postMessage = function(payload, ...rest) {
      if (payload?.request?.provider !== "elk-layered" || injection.next === "pass") {
        return send.call(this, payload, ...rest);
      }
      const receive = this.onmessage;
      const fail = () => receive({ data: { id: payload.id, error: serializeWorkerError(TestElk.layout()) } });
      if (injection.next === "fail") queueMicrotask(fail);
      else injection.releases.push(fail);
    };
  }, { message, cause, code });
}
