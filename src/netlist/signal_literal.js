// The stored digit count follows the source spelling. An explicitly sized
// literal can contain a short digit string and an arbitrarily wide zero fill.
const bitsPerDigit = { b: 1, o: 3, h: 4 };
const allowedDigits = { b: /^[01xz?]+$/, o: /^[0-7xz?]+$/, d: /^(?:\d+|[xz?])$/, h: /^[0-9a-fxz?]+$/ };
const maximumDecimalDigits = 4096;

export function makeSignalLiteral(spelling, span) {
  const name = String(spelling);
  const common = { kind: "literal", name, displayName: name, span, literal: true };
  const unbased = /^'([01xz])$/i.exec(name);
  if (unbased) {
    const digit = unbased[1].toLowerCase();
    return { ...common, width: 1, signed: false, declaredWidth: null, radix: "b", digits: digit,
      fillBit: digit, extensionBit: digit, contextFill: true };
  }
  const based = /^(\d+)?'([sS])?([bBoOdDhH])([0-9a-fA-FxXzZ?_]+)$/.exec(name);
  if (based) {
    const radix = based[3].toLowerCase(), signed = Boolean(based[2]);
    const declaredWidth = based[1] !== undefined ? Number(based[1]) : null;
    const digits = based[4].replaceAll("_", "").toLowerCase();
    if (!allowedDigits[radix].test(digits)) return unresolvedLiteral(common, "invalid-literal-digits");
    if (declaredWidth !== null && (!Number.isSafeInteger(declaredWidth) || declaredWidth < 1)) {
      return unresolvedLiteral(common, "unsafe-literal-width");
    }
    if (radix === "d" && digits.length > maximumDecimalDigits) return unresolvedLiteral(common, "literal-digit-budget");
    const encoded = radix === "d" && /^\d+$/.test(digits) ? BigInt(digits).toString(2) : digits;
    const encodedRadix = radix === "d" ? "b" : radix;
    const digitWidth = encoded.length * bitsPerDigit[encodedRadix];
    if (declaredWidth === null && digitWidth > 32) return unresolvedLiteral(common, "unsupported-literal-width");
    const fillBit = normalizeUnknownDigit(encoded[0]) || "0";
    return { ...common, width: declaredWidth ?? 32, signed, declaredWidth, radix: encodedRadix, digits: encoded, fillBit,
      extensionBit: declaredWidth === null && !signed ? fillBit : "0" };
  }
  if (/^[+-]?\d[\d_]*$/.test(name)) {
    if (name.length > maximumDecimalDigits) return unresolvedLiteral(common, "literal-digit-budget");
    const value = Number(name.replaceAll("_", ""));
    if (!Number.isSafeInteger(value) || value < -2147483648 || value > 2147483647) {
      return unresolvedLiteral(common, "unsupported-literal-width");
    }
    return { ...common, width: 32, signed: true, declaredWidth: null, radix: "b",
      digits: BigInt.asUintN(32, BigInt(value)).toString(2), fillBit: "0" };
  }
  return unresolvedLiteral(common, "unsupported-literal");
}

export function readSignalLiteralBit(sequence, position) {
  if (sequence.width === null || !Number.isSafeInteger(position) || position < 0 || position >= sequence.width) return null;
  const fromRight = sequence.width - 1 - position;
  const digitSize = bitsPerDigit[sequence.radix];
  const raw = sequence.digits.at(-1 - Math.floor(fromRight / digitSize));
  if (raw === undefined) return sequence.fillBit;
  const unknownBit = normalizeUnknownDigit(raw);
  if (unknownBit) return unknownBit;
  return String((Number.parseInt(raw, { b: 2, o: 8, h: 16 }[sequence.radix]) >> (fromRight % digitSize)) & 1);
}

function normalizeUnknownDigit(digit) {
  if (digit === "x") return "x";
  if (digit === "z" || digit === "?") return "z";
  return null;
}

function unresolvedLiteral(common, reason) {
  return { ...common, width: null, signed: null, reason };
}
