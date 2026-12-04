import { getLayoutProvider } from "../../src/layout/layoutProvider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../src/layout/providerDefaults.js";
import { normalizeLayoutPolicy } from "../../src/layout/layoutPolicy.js";
import { applyPositionedOverrides } from "../../src/layout/positionedRouting.js";

// Compose the same active-provider / Adjust boundaries used by a workspace.
// Keep raw schematic fixtures useful without retaining the retired engine.
export async function layoutGraph(graph, options = {}) {
  const layoutPolicy = normalizeLayoutPolicy(options.layoutPolicy || {}, options);
  const positioned = await getLayoutProvider(DEFAULT_LAYOUT_PROVIDER_ID).layout(graph, { ...options, layoutPolicy });
  return applyPositionedOverrides(positioned, { ...options, layoutPolicy });
}
