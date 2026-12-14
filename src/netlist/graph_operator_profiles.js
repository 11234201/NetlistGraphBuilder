import { OPERATOR_PROFILE_LIMITS } from "../infer/operator_profiles.js";
import { resolveCellSemantics } from "../infer/cell_semantics.js";
import { cellDependencyModel } from "../infer/cell_dependency_model.js";
import { expressionCellSemantics } from "./expression_graph.js";

// Expression lowering only needs directions. Resolve actual widths and
// parameter values after lowering, with the current occurrence's resolver.
export function resolveGraphCellSemantics(cell, resolver, options, directionsOnly = false) {
  const semantics = cell.expressionOperator ? expressionCellSemantics(cell)
    : resolveCellSemantics(cell, { ...options, getPinWidth: resolver.getPinWidth, directionsOnly,
      operatorInputs(kind, directions, exact) {
        return { pins: describeOperatorPins(cell, kind, directions, resolver),
          parameters: exact?.source === "known-yosys-type" ? readParameterFacts(cell, resolver) : undefined };
      } });
  if (directionsOnly) return semantics;
  const operatorInfo = cell.expressionOperator || semantics.operatorInfo;
  const dependencyModel = cellDependencyModel(semantics.kind, operatorInfo, {
    pinDirections: semantics.pinDirections, builtinCell: semantics.builtinCell, libraryCell: semantics.libraryCell,
    pins: cell.pins, getPinWidth: resolver.getPinWidth
  });
  return { ...semantics, operatorInfo, dependencyModel };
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
