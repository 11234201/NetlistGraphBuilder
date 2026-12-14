import { getExactOperatorType, OPERATOR_PROFILE_LIMITS, resolveOperatorProfile } from "../infer/operator_profiles.js";
import { hasMuxToken } from "../infer/defaultCellRules.js";

const authoritativeSources = new Set(["module-definition", "user-config", "library", "builtin"]);

export function resolveGraphOperator(cell, cellKind, directions, resolver, profiles) {
  if (authoritativeSources.has(cellKind.source)) {
    return cellKind.kind === "mux" ? resolveGateMux(cell, cellKind, directions, resolver) : null;
  }
  const selector = (cellKind.naming?.family === "MUX" || cellKind.naming?.family === "PMUX") && hasMuxToken(cell.type);
  if (!selector && !cell.type.startsWith("OP_") && !profiles?.namespaces && !getExactOperatorType(cell.type, profiles)) {
    return cellKind.kind === "mux" ? resolveGateMux(cell, cellKind, directions, resolver) : null;
  }
  const properties = Object.hasOwn(profiles?.properties || {}, cell.type) ? profiles.properties[cell.type] : undefined;
  const pins = describeOperatorPins(cell, cellKind, directions, resolver);
  const parameters = getExactOperatorType(cell.type, profiles)?.source === "known-yosys-type"
    ? readParameterFacts(cell, resolver) : undefined;
  const result = resolveOperatorProfile({ cellType: cell.type, instance: cell.instance, span: cell.span, pins, properties, parameters }, profiles);
  if (!result.applicable && !result.diagnostics?.length) {
    return cellKind.kind === "mux" ? resolveGateMux(cell, cellKind, directions, resolver) : null;
  }
  if (!result.applicable) return { ...result, origin: "instance", provenance: "candidate", semanticSource: cellKind.source };
  if (!result.recognized && cellKind.kind !== "blackbox") return null;
  if (result.ports?.length && result.ports.every(({ actualWidth }) => actualWidth === 1) &&
    ["and", "or", "xor", "xnor", "buf", "not"].includes(cellKind.kind) && !getExactOperatorType(cell.type, profiles)?.profile) return null;
  return { ...result, origin: "instance", semanticSource: cellKind.source };
}

function readParameterFacts(cell, resolver) {
  const entries = cell.parameterOverrides?.kind === "named" ? cell.parameterOverrides.entries : [];
  if (entries.length > OPERATOR_PROFILE_LIMITS.pins) return {};
  const facts = Object.create(null), duplicate = new Set();
  for (const entry of entries) {
    if (Object.hasOwn(facts, entry.name)) duplicate.add(entry.name);
    const result = resolver.parameterEnvironment.evaluate(entry.expression);
    facts[entry.name] = result.status === "known" ? result.value : null;
  }
  for (const name of duplicate) facts[name] = null;
  return facts;
}

function resolveGateMux(cell, cellKind, directions, resolver) {
  const pins = describeOperatorPins(cell, cellKind, directions, resolver);
  if (pins.length > OPERATOR_PROFILE_LIMITS.pins) {
    const result = resolveOperatorProfile({ cellType: cell.type, instance: cell.instance, span: cell.span, pins },
      { aliases: [{ type: cell.type, family: "MUX" }], namespaces: [] });
    return { ...result, origin: "instance", semanticSource: cellKind.source };
  }
  const definitions = { [cell.type]: { id: "gate.mux.v1", family: "MUX", source: cellKind.source,
    ports: pins.map(({ name, direction, role }) => {
      const expectedDirection = role === "select" ? "input" : direction;
      const expectedRole = role === "select" ? role : direction === "output" ? "result" : "data";
      return { name, direction: expectedDirection, role: expectedRole };
    }) } };
  const result = resolveOperatorProfile({ cellType: cell.type, instance: cell.instance, span: cell.span, pins },
    { definitions, namespaces: [] });
  return { ...result, origin: "instance", semanticSource: cellKind.source };
}

function describeOperatorPins(cell, cellKind, directions, resolver) {
  if (cell.pins.length > OPERATOR_PROFILE_LIMITS.pins) return cell.pins;
  return cell.pins.flatMap((pin) => {
    const rule = directions[pin.pinDisplayName || pin.pin];
    if (["power", "internal"].includes(rule?.role)) return [];
    const direction = evidencedDirection(rule, cellKind, pin.pin, true);
    const directionSource = direction !== "unknown" && rule?.source === "fallback" ? "operator-pin-name" : rule?.source;
    const actual = resolver.getPinSequence(pin);
    return [{ name: pin.pin, displayName: pin.pinDisplayName, direction, directionSource,
      ...(rule?.role === "select" ? { role: rule.role, roleSource: rule.source } : {}),
      actualWidth: !actual.reason && actual.width > 0 ? actual.width : null, actualSigned: actual.signed, span: actual.span }];
  });
}

export function evidencedDirection(rule, kind, pin, operatorConvention = false) {
  if (!rule || rule.source === "fallback-guarantee") return "unknown";
  if (rule.source !== "fallback") return rule.direction;
  if ((operatorConvention || kind.kind !== "blackbox") && /^(?:[A-H]|(?:A|D|I)\d+|CI|CLK|CK|EN|RST|RN|RESET|SET|SN|DATA)$/.test(pin)) return "input";
  return "unknown";
}
