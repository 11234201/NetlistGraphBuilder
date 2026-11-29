// Necessary screening conditions only. Passing these metrics never substitutes
// for human visual review, exact curve clearance, or browser acceptance.
export function screenComparison(candidate, reference) {
  const reasons = [];
  if (!candidate || candidate.incomplete) reasons.push("candidate-evaluation-incomplete");
  const hardFields = ["curveNodeCollisionCount", "arrowNodeCollisionCount", "nodeBoundingBoxOverlapCount", "selfCrossingCount"];
  for (const field of hardFields) {
    if (candidate?.[field] > 0) reasons.push(`${field}:${candidate[field]}`);
  }
  if (candidate?.overlapAmbiguityCount > 0) reasons.push(`overlapAmbiguityCount:${candidate.overlapAmbiguityCount}`);
  const referenceComplete = reference && !reference.incomplete && Number.isFinite(reference.crossingCount);
  if (referenceComplete && candidate && Number.isFinite(candidate.crossingCount) && candidate.crossingCount > reference.crossingCount) {
    reasons.push(`crossing-regression:${candidate.crossingCount-reference.crossingCount}`);
  }
  return { status: reasons.length ? "rejected-by-screening" : referenceComplete ? "requires-visual-review" : "reference-unavailable",
    reasons, acceptedReplacement: false,
    crossingDelta: referenceComplete && Number.isFinite(candidate?.crossingCount) ? candidate.crossingCount-reference.crossingCount : null,
    lengthRatio: referenceComplete && reference.totalCurveLength > 0 && Number.isFinite(candidate?.totalCurveLength)
      ? candidate.totalCurveLength / reference.totalCurveLength : null,
    note: "Approximate screening only; no automatic claim of equivalent layout quality." };
}
