export const ROUTE_SEARCH_LIMITS = Object.freeze({
  // Sample the midpoint, then this many alternatives on each side.
  localChannelAlternatives: 8,
  // Each outer round tries both sides. Local obstacle lanes are independent.
  minimumOuterLaneAttempts: 8
});

export const ROUTE_GEOMETRY_POLICY = Object.freeze({
  // Keep the target approach outside the node padding; the horizontal corner
  // has its own minimum visibility rule below.
  targetApproachClearance: 9,
  minimumVisibleTargetCornerGap: 16,
  maximumEndpointInset: 24,
  minimumEndpointInset: 2,
  reverseEndpointInset: 12
});
