import {jsonDigest} from './json_digest.js';

// Algorithm ordering identity excludes presentation names and optional P4-only
// clearances: changing clearance must not randomly select another P3 ordering.
// The canonical inputDigest remains the authoritative complete input identity.
export function structuralOrderingKey(canonical) {
  const { nodes, edges, selfLoops, physicalNets, options } = canonical;
  return jsonDigest({ nodes, edges, selfLoops, physicalNets, options },
    ({ displayName, nodeSpacing, ...node }) => node);
}
