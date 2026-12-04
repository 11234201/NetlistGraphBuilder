import { resolveOperatorProfile } from "../infer/operator_profiles.js";

export function resolveGraphOperator(cell, cellKind, directions, resolver, profiles) {
  if (["module-definition", "user-config", "library", "builtin"].includes(cellKind.source)) return null;
  if (!cell.type.startsWith("OP_") && !profiles?.namespaces && !profiles?.aliases) return null;
  const definition = profiles?.definitions instanceof Map
    ? profiles.definitions.get(cell.type) : Object.hasOwn(profiles?.definitions || {}, cell.type) ? profiles.definitions[cell.type] : undefined;
  const properties = Object.hasOwn(profiles?.properties || {}, cell.type) ? profiles.properties[cell.type] : undefined;
  const pins = cell.pins.map((pin) => {
    const direction = directions[pin.pinDisplayName || pin.pin];
    const actual = resolver.getPinSequence(pin);
    const evidenced = evidencedDirection(direction, cellKind, pin.pin, true);
    return { name: pin.pin, displayName: pin.pinDisplayName, direction: evidenced,
      directionSource: evidenced !== "unknown" && direction?.source === "fallback" ? "operator-pin-name" : direction?.source,
      actualWidth: !actual.reason && actual.width > 0 ? actual.width : null, actualSigned: actual.signed, span: actual.span };
  });
  const result = resolveOperatorProfile({ cellType: cell.type, instance: cell.instance, span: cell.span, pins, properties },
    { ...profiles, profile: definition });
  if (!result.applicable) return null;
  if (!result.recognized && cellKind.kind !== "blackbox") return null;
  if (result.ports?.length && result.ports.every(({ actualWidth }) => actualWidth === 1) &&
    ["and", "or", "xor", "xnor", "buf", "not"].includes(cellKind.kind) && !definition) return null;
  return result;
}

export function evidencedDirection(rule, kind, pin, operatorConvention = false) {
  if (!rule || rule.source === "fallback-guarantee") return "unknown";
  if (rule.source !== "fallback") return rule.direction;
  if ((operatorConvention || kind.kind !== "blackbox") && /^(?:[A-H]|(?:A|D|I)\d+|CI|CLK|CK|EN|RST|RN|RESET|SET|SN|DATA)$/.test(pin)) return "input";
  return "unknown";
}
