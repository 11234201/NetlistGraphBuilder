import {inputDigest} from './input_digest.js';

// Algorithm ordering identity excludes presentation names and optional P4-only
// clearances: changing clearance must not randomly select another P3 ordering.
// The canonical inputDigest remains the authoritative complete input identity.
export function structuralOrderingKey(canonical) {
  return inputDigest(JSON.stringify({nodes: canonical.nodes.map(({displayName, nodeSpacing, ...node}) => node),
    edges: canonical.edges, selfLoops: canonical.selfLoops,
    physicalNets: canonical.physicalNets, options: canonical.options}));
}
