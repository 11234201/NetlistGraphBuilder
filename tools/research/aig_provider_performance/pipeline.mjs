import { projectAigDot } from "../../../src/domains/aig/aig_projection.js";
import { graphvizJsonToGeometry } from "../../../src/layout/graphviz_geometry.js";
import { createMeasuredDag } from "../aig_fast_layout/measurement.mjs";
import { sanitizeLogDetails } from "../../../src/foundation/log_details.js";

// This adapter measures the current acquisition dependency honestly. Frozen
// relative shapes contain position-serialization offsets, so node-only renders
// cannot reproduce them. A live full render of the recorded measurement view
// is required; its complete cost belongs to the candidate's model->geometry API.
// No reference geometry, dimensions, correction table or cache enters this API.
export function runProviderPipeline(engine, input, dependencies = {}) {
  const { viz, layout, clock = () => performance.now(), projectDot = projectAigDot,
    convertGeometry = graphvizJsonToGeometry, createMeasured = createMeasuredDag } = dependencies;
  if (!["candidate", "dot"].includes(engine)) throw Object.assign(new Error("Unknown provider engine"), { code: "AIG_PROVIDER_ENGINE" });
  const started = clock(), timingsMs = { projection: 0, renderAndParse: 0, conversion: 0, measurement: 0, candidateLayout: 0 };
  const { model, presentation, measurementPresentation, layoutOptions } = input;
  const labels = new Map(model.nodes.map(node => [node.id, node.label]));
  const dot = projectDot(model, engine === "candidate" ? measurementPresentation : presentation);
  timingsMs.projection = clock() - started;
  let step = clock();
  const rendered = viz.render(dot, { engine: "dot", format: "json" });
  if (rendered.status !== "success") throw Object.assign(new Error("Graphviz geometry acquisition failed"), {
    name: "AigProviderRenderError", code: "AIG_PROVIDER_RENDER",
    diagnostic: { engine, errors: sanitizeLogDetails(rendered.errors) }
  });
  const parsed = JSON.parse(rendered.output);
  timingsMs.renderAndParse = clock() - step;
  step = clock();
  const acquiredGeometry = convertGeometry(parsed, { nodeLabels: labels });
  timingsMs.conversion = clock() - step;
  let geometry = acquiredGeometry, measured, stats, coreTimingsMs;
  if (engine === "candidate") {
    step = clock();
    measured = createMeasured(model, acquiredGeometry);
    timingsMs.measurement = clock() - step;
    step = clock();
    const result = layout(measured, layoutOptions);
    geometry = result.geometry; stats = result.stats; coreTimingsMs = result.timingsMs;
    timingsMs.candidateLayout = clock() - step;
  }
  timingsMs.total = clock() - started;
  // Diagnostic sanitization is outside the provider clock, like hash checks.
  return { geometry, measured, stats, coreTimingsMs, timingsMs, dot,
    warnings: sanitizeLogDetails(rendered.errors || []) };
}
