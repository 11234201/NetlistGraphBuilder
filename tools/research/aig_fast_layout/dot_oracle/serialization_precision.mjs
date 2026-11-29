import assert from "node:assert/strict";

// Graphviz 16.1.0 lib/common/output.c:302,305,307 serializes node position,
// height and width with %.5g. FORMAT_JSON invokes xdot rendering
// (gvrender_core_json.c:62), whose begin_graph calls attach_attrs_and_arrows
// (gvrender_core_dot.c:418). This is a serialization interval,
// not a geometric tolerance or a layout-quality acceptance threshold.
export const GRAPHVIZ_SERIALIZATION = Object.freeze({ format: "%.5g", significantDigits: 5,
  sourceCommit: "e41c710710be080ad37af1b51c6e2f8beffa9ee5", sourceFile: "lib/common/output.c",
  positionLine: 302, heightLine: 305, widthLine: 307, arithmeticRelativeEpsilonMultiplier: 4 });

export function serializationInterval(reference, literal = String(reference)) {
  assert.ok(Number.isFinite(reference), "Reference must be finite");
  assert.ok(typeof literal === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(literal), "Invalid serialized numeric literal");
  // JSON normalization erases a negative zero's sign; both denote the same point.
  assert.ok(Number(literal) === reference, "Serialized literal disagrees with normalized value");
  assert.ok(Number(reference.toPrecision(5)) === reference, "Reference is not quantized to five significant digits");
  if (reference === 0) return { lower: 0, upper: 0, step: 0, literal };
  const magnitude = Math.abs(reference), [mantissa, exponentText] = magnitude.toExponential().split("e");
  const step = 10 ** (Number(exponentText) - 4);
  assert.ok(Number.isFinite(step) && step > 0, "Serialization interval exceeds supported floating-point range");
  // At a power of ten the lower-magnitude side has a ten-times smaller
  // quantization step: e.g. '10000' represents [9999.95, 10000.5]. A symmetric
  // ±0.5 bound would incorrectly admit 9999.8, which %.5g prints as 9999.8.
  const towardZero = mantissa === "1" ? step / 20 : step / 2;
  const lowerMagnitude = magnitude - towardZero, upperMagnitude = magnitude + step / 2;
  return { lower: reference > 0 ? lowerMagnitude : -upperMagnitude,
    upper: reference > 0 ? upperMagnitude : -lowerMagnitude, step, literal };
}

export function compareSerializedValue(actual, reference, literal) {
  assert.ok(Number.isFinite(actual), "Actual value must be finite");
  const interval = serializationInterval(reference, literal);
  const arithmeticSlack = reference === 0 ? 0 : GRAPHVIZ_SERIALIZATION.arithmeticRelativeEpsilonMultiplier * Number.EPSILON *
    Math.max(Math.abs(actual), Math.abs(interval.lower), Math.abs(interval.upper));
  return { ...interval, actual, reference, difference: Math.abs(actual - reference), arithmeticSlack,
    compatible: actual >= interval.lower - arithmeticSlack && actual <= interval.upper + arithmeticSlack };
}
