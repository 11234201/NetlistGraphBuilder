// Representative retired Simple preferences from Session/Golden archives.
export const LEGACY_LAYOUT_POLICY = {
  name: "schematic-readable-v1",
  spacing: {
    x: 900, y: 200, branchTopY: 100, branchLanePitch: 300,
    branchBandSize: 32, branchBandGap: 240, focusedTreeGroupGap: 800,
    recursiveTreeMaximumShift: 128, branchCenterGap: 4000, compactX: 400,
    fanoutX: 600, focusedFanoutX: 900, compactYGap: 40, fanoutYGap: 80,
    wireLanePitch: 48
  },
  features: {
    alignDrivenLinks: false, branchAwareLanes: false, balancedLayerPlacement: false,
    symmetricBranchPlacement: false, recursiveFocusedTreePlacement: false,
    localizeSingleFanoutInputs: false, minimalSpanLayering: true,
    longEdgeDummies: false, physicalCarrierRouting: false,
    routingDrivenLayerSpacing: false, wholeProperLayering: false
  },
  layering: {
    relaxationSweeps: 32, boundaryAnchor: "source", anchorPrimaryPorts: false,
    carrierMinimumFanout: 32, wholeCarrierMinimumFanout: 32,
    wholeCarrierMinimumSpan: 32, wholeProperLayeringMinimumNodes: 10000,
    maxDummyNodes: 200000
  }
};
