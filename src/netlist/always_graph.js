import { LIBERTY_LIMITS } from "../contracts/liberty.js";
import { analyzeExpressionSemantics } from "../infer/expression_semantics.js";
import { createModuleConnectionResolver } from "./connection_resolver.js";
import { makeSignalLiteral } from "./signal_literal.js";
import { evaluateConstantExpression } from "./parameter_environment.js";

export const ALWAYS_SEMANTICS_VERSION = 4;
export const ALWAYS_LOWERING_LIMITS = Object.freeze({ blocks: 2048, depth: 64, statements: 4096,
  targets: 256, expressionNodes: 20000, generatedNodes: 20000, moduleSteps: 200000, fingerprintLength: 200000,
  fingerprintCacheText: 2000000, moduleDescriptorText: 4000000 });

// This pure pass produces derived cells and wiring, retaining the parser IR.
// The shared expression pass still owns typing, resizing and operator creation.
export function lowerAlwaysBlocks(module, { resolver = createModuleConnectionResolver(module) } = {}) {
  const blocks = module.alwaysBlocks || [];
  const supplies = (module.nets || []).filter((net) => ["supply0", "supply1"].includes(net.storageKind || net.declaredKind));
  if (!blocks.length && !supplies.length) return null;
  const diagnostics = [...module.diagnostics], candidates = [], assigns = [];
  const declarations = new Map(), prefix = reservePrefix([...module.nets.map(({ name }) => name), ...module.cells.map(({ instance }) => instance)]);
  for (const declaration of [...module.nets, ...module.ports]) {
    const previous = declarations.get(declaration.name);
    declarations.set(declaration.name, { ...previous, ...declaration,
      unsupportedDeclaration: previous?.unsupportedDeclaration || declaration.unsupportedDeclaration });
  }
  const parameterNames = new Set((module.parameters || []).map(({ name }) => name));
  // Speculative folding must not record "unknown parameter" for an ordinary
  // runtime signal. The pure evaluator owns types; only declared parameter
  // lookups reach the diagnostic-producing environment, preserving real errors.
  const probeConstant = (value, options = {}) => evaluateConstantExpression(syntax(value), (name) => {
    const declaration = declarations.get(name);
    return parameterNames.has(name) && (!declaration || declaration.declaredKind === "implicit")
      ? resolver.parameterEnvironment.resolve(name) : undefined;
  }, options);
  let moduleSteps = 0, descriptorText = 0;
  const spend = (count = 1) => {
    moduleSteps += count;
    if (moduleSteps > ALWAYS_LOWERING_LIMITS.moduleSteps) fail("always-lowering-budget", "Module exceeds its procedural lowering work budget", { moduleBudget: true });
  };
  const report = (block, error) => {
    if (diagnostics.length < LIBERTY_LIMITS.maxDiagnostics) diagnostics.push({ code: error.code, message: error.message, severity: "warning",
      partial: true, operation: "netlist.always.resolve", moduleName: module.name, span: block.span, ...error.details });
  };
  try {
    if (blocks.length > ALWAYS_LOWERING_LIMITS.blocks) fail("always-lowering-budget", "Module exceeds the procedural block budget", { moduleBudget: true });
    for (const block of blocks) {
      try {
        preflight(block);
        if (block.syntaxStatus === "partial") {
          // Parser diagnostics already own this syntax failure. Never lower a
          // recovered AST after a missing condition/event has been discarded.
          if (!module.diagnostics.some((entry) => entry.operation === "netlist.always.resolve" &&
            entry.span?.line >= block.span?.line && entry.span?.line <= block.span?.endLine)) {
            fail("always-unsupported-statement", "Partially parsed procedural blocks cannot be lowered");
          }
          continue;
        }
        candidates.push(...compileBlock(block));
        if (candidates.length > ALWAYS_LOWERING_LIMITS.generatedNodes) fail("always-lowering-budget", "Module exceeds the generated register budget", { moduleBudget: true });
      } catch (error) {
        if (!(error instanceof AlwaysLoweringFailure) || error.details?.moduleBudget) throw error;
        report(block, error);
      }
    }
  } catch (error) {
    if (!(error instanceof AlwaysLoweringFailure)) throw error;
    // A module-wide limit cannot select an arbitrary source-order prefix.
    candidates.length = 0;
    report(module, error);
  }
  for (const supply of [...supplies].sort((left, right) => compareText(left.name, right.name))) {
    const lhsConnection = reference(supply.name, supply.displayName, supply.span, supply.escaped);
    const sequence = resolver.getExpressionSequence(lhsConnection);
    if (supply.unsupportedDeclaration || !sequence.width || sequence.reason) {
      report(supply, new AlwaysLoweringFailure("always-unsupported-statement", "Supply declaration cannot be resolved safely", { target: supply.name }));
      continue;
    }
    const rhsConnection = { kind: "literal", text: (supply.storageKind || supply.declaredKind) === "supply0" ? "'0" : "'1", span: supply.span };
    assigns.push({ lhs: supply.name, lhsDisplayName: supply.displayName, lhsConnection,
      rhs: rhsConnection.text, rhsDisplayName: rhsConnection.text, rhsConnection, rhsKind: "literal", span: supply.span, origin: "supply" });
  }
  // Content descriptors, collision groups and multiset slots are independent of
  // block order, declaration order and unrelated target assignment order.
  const hashes = new Map(), slots = new Map(), cells = [], unsupportedAssigns = [...(module.unsupportedAssigns || [])];
  const groups = [...new Set(candidates.map(({ group }) => group))]
    .sort((left, right) => compareText(left.descriptor, right.descriptor));
  const groupSlots = new Map(), groupHashes = new Map();
  for (const group of groups) {
    const hash = structuralHash(group.descriptor);
    if (!groupHashes.has(hash)) groupHashes.set(hash, new Map());
    const collisions = groupHashes.get(hash);
    if (!collisions.has(group.descriptor)) collisions.set(group.descriptor, collisions.size);
    const slot = groupSlots.get(group.descriptor) || 0;
    groupSlots.set(group.descriptor, slot + 1);
    group.id = `${prefix}/group/${hash}:${collisions.get(group.descriptor)}:${slot}`;
  }
  for (const candidate of candidates.sort((left, right) => compareText(left.descriptor, right.descriptor))) {
    const { descriptor } = candidate, hash = structuralHash(descriptor);
    if (!hashes.has(hash)) hashes.set(hash, new Map());
    const collisions = hashes.get(hash);
    if (!collisions.has(descriptor)) collisions.set(descriptor, collisions.size);
    const slot = slots.get(descriptor) || 0;
    slots.set(descriptor, slot + 1);
    const identity = `${prefix}/${candidate.combinational ? "comb" : "cell"}/${hash}:${collisions.get(descriptor)}:${slot}`;
    if (candidate.combinational) {
      unsupportedAssigns.push({ lhsConnection: candidate.target.connection,
        rhsConnection: { kind: "unsupported", expression: candidate.value, span: candidate.value.span },
        syntax: { lhs: candidate.target.name }, span: candidate.target.span,
        alwaysSource: { kind: "always", alwaysKind: candidate.block.kind, structuralId: identity,
          target: candidate.target.name, span: candidate.target.span, ownerSpan: candidate.block.span,
          groupId: candidate.group.id, operatorCount: candidate.operatorCount } });
    } else cells.push(makeCell(candidate, identity, slot > 0));
  }
  for (const cell of cells) {
    const key = cell.expressionOperator.source.descriptor;
    if (slots.get(key) > 1) cell.expressionOperator.source.ambiguousOccurrence = true;
    delete cell.expressionOperator.source.descriptor;
  }
  const derived = { ...module, cells: [...module.cells, ...cells], assigns: [...module.assigns, ...assigns],
    ...(unsupportedAssigns.length ? { unsupportedAssigns } : {}), diagnostics };
  return { module: derived, diagnostics };

  function preflight(block) {
    let nodes = 0;
    const active = new WeakSet();
    const visit = (value, depth) => {
      if (!value || typeof value !== "object") return;
      spend();
      if (depth > ALWAYS_LOWERING_LIMITS.depth * 3 || ++nodes > ALWAYS_LOWERING_LIMITS.expressionNodes) {
        fail("always-lowering-budget", "Procedural syntax exceeds its structure budget");
      }
      if (active.has(value)) fail("always-unsupported-statement", "Cyclic procedural syntax cannot be lowered");
      if (value.kind === "reference" && !value.literal && declarations.get(value.rootName || value.name)?.unsupportedDeclaration) {
        fail("always-unsupported-statement", "Unsupported memory or multidimensional declarations cannot be read or written by this procedural subset");
      }
      active.add(value);
      for (const [key, child] of Object.entries(value)) if (!["span", "path"].includes(key)) {
        if (Array.isArray(child)) for (const item of child) visit(item, depth + 1);
        else visit(child, depth + 1);
      }
      active.delete(value);
    };
    visit(block, 0);
  }

  function compileBlock(block) {
    if (block.kind === "always_latch") fail("always-inferred-latch", "Explicit latch processes are outside the supported subset");
    const combinational = block.sensitivity?.kind === "star";
    if (block.kind === "always_comb" && (!combinational || !block.sensitivity.implicit) || block.kind === "always_ff" && combinational) {
      fail("always-unsupported-sensitivity", "Procedural keyword and sensitivity control do not match the supported subset");
    }
    const targets = new Map(), targetByStatement = new WeakMap(), assignmentKinds = new Set();
    let statementCount = 0;
    const keyFor = createStructuralKey(resolver, spend);
    const same = (left, right) => left === right || keyFor(left) === keyFor(right);
    const scan = (statement, depth = 0) => {
      if (!statement) return;
      spend();
      if (++statementCount > ALWAYS_LOWERING_LIMITS.statements || depth > ALWAYS_LOWERING_LIMITS.depth) fail("always-lowering-budget", "Procedural statement budget exceeded");
      if (statement.kind === "block") { statement.statements.forEach((child) => scan(child, depth + 1)); return; }
      if (statement.kind === "if") {
        const known = combinational ? constantTruth(statement.condition) : null;
        if (known !== false) scan(statement.consequent, depth + 1);
        if (known !== true) scan(statement.alternate, depth + 1);
        return;
      }
      if (statement.kind === "case") {
        if (statement.items.filter((item) => item.default).length > 1) fail("always-unsupported-statement", "Case has multiple default branches");
        for (const item of statement.items) {
          if (!item.default && (!item.labels.length || item.labels.some((label) => !readConstant(label, probeConstant)))) {
            fail("always-unsupported-statement", "Case labels must be integral constants");
          }
        }
        const selected = combinational && knownCaseBranch(statement);
        if (selected?.known) scan(selected.item?.body, depth + 1);
        else statement.items.forEach((item) => scan(item.body, depth + 1));
        return;
      }
      if (statement.kind !== "assign") fail(statement.code === "always-lowering-budget" ? statement.code : "always-unsupported-statement",
        "Unsupported statement prevents lowering this procedural block", { keyword: statement.keyword });
      assignmentKinds.add(statement.assignmentKind);
      const sequence = resolver.getExpressionSequence(statement.lhsConnection), declaration = declarations.get(sequence.rootName);
      if (!["reference", "select"].includes(syntax(statement.lhsConnection)?.kind) ||
          sequence.kind !== "reference" || !sequence.width || sequence.reason || !withinDeclaredSignal(sequence, resolver) || !declaration || declaration.unsupportedDeclaration ||
          !["reg", "logic"].includes(declaration.storageKind || declaration.declaredKind) || ["input", "inout"].includes(declaration.direction)) {
        fail("always-unsupported-statement", "Procedural target must be a declared variable with a constant selection");
      }
      const key = JSON.stringify([sequence.rootName, sequence.left, sequence.right, sequence.scalar, sequence.escapedRoot]);
      targetByStatement.set(statement, key);
      if (!targets.has(key)) targets.set(key, { key, connection: statement.lhsConnection, sequence,
        name: statement.lhsConnection.displayName || sequence.displayName || sequence.rootName, span: statement.span });
      if (targets.size > ALWAYS_LOWERING_LIMITS.targets) fail("always-lowering-budget", "Procedural target budget exceeded");
    };
    scan(block.body);
    if (assignmentKinds.size > 1) fail("always-mixed-assignment-kind", "Mixed blocking and nonblocking procedural assignments are unsupported");
    if (assignmentKinds.has(combinational ? "<=" : "=")) fail("always-unsupported-statement",
      combinational ? "Combinational blocks require blocking assignments" : "Edge-triggered blocks require nonblocking assignments");
    if (!targets.size) return [];
    const targetList = [...targets.values()].sort((left, right) => compareText(left.key, right.key));
    const intervals = [...targetList].sort((left, right) => compareText(left.sequence.rootName, right.sequence.rootName) ||
      Math.min(left.sequence.left, left.sequence.right) - Math.min(right.sequence.left, right.sequence.right));
    for (let index = 1; index < intervals.length; index++) {
      const previous = intervals[index - 1].sequence, current = intervals[index].sequence;
      if (previous.rootName === current.rootName && Math.min(current.left, current.right) <= Math.max(previous.left, previous.right)) {
        fail("always-sequential-overwrite-unsupported", "Overlapping procedural target selections are unsupported", { target: current.rootName });
      }
    }
    if (combinational) rejectBlockingReadback(block.body, intervals);
    const initial = new Map(targetList.map((target) => [target.key, combinational ? null : syntax(target.connection)]));
    const decisions = reduce(block.body, initial);
    const timing = combinational ? null : classifyTiming(block, decisions.get(targetList[0].key), resolver, same, probeConstant);
    // Commit nothing from this block until all targets and expressions pass.
    const result = [];
    for (const target of targetList) {
      let value = decisions.get(target.key);
      if (combinational) {
        if (missingPath(value)) fail("always-inferred-latch", "Combinational target is not assigned on every path", { target: target.sequence.rootName });
        value = prepareDecision(value, target);
        const dataInfo = validate(value, target.sequence.width, target);
        const descriptor = JSON.stringify([module.name, target.key, "combinational", keyFor(value)]);
        reserveDescriptor(descriptor);
        result.push({ combinational: true, block, target, value, descriptor, operatorCount: countOperators(dataInfo) });
        continue;
      }
      const properties = { clockEdge: evidence(timing.clock.edge === "negedge" ? "falling" : "rising") }, controls = [];
      const hold = syntax(target.connection), condition = value?.kind === "procedural-branch" && controlPredicate(value.condition, resolver, probeConstant);
      let resetConstant = null;
      if (timing.reset) {
        const extracted = extractReset(value, timing.reset, resolver, same, probeConstant, target.sequence.width);
        if (!extracted) {
          const mismatch = condition && condition.polarity !== timing.reset.polarity && readConstant(value.thenValue, probeConstant);
          fail(mismatch ? "always-reset-polarity-mismatch" : "always-unsupported-sensitivity",
            mismatch ? "Reset branch polarity conflicts with the sensitivity edge" : "Asynchronous reset must assign every target an integral constant",
            { target: target.sequence.rootName });
        }
        controls.push({ name: "ARST", role: "reset", connection: timing.reset.connection });
        properties.resetKind = evidence("async"); properties.resetPolarity = evidence(timing.reset.polarity);
        properties.resetValue = evidence(extracted.constant.text); resetConstant = extracted.constant; value = extracted.data;
      } else if (condition) {
        let extracted = extractReset(value, condition, resolver, same, probeConstant, target.sequence.width), predicate = condition;
        if (!extracted) {
          predicate = { ...condition, polarity: invertPolarity(condition.polarity) };
          extracted = extractReset(value, predicate, resolver, same, probeConstant, target.sequence.width);
        }
        if (extracted) {
          controls.push({ name: "SRST", role: "reset", connection: predicate.connection });
          properties.resetKind = evidence("sync"); properties.resetPolarity = evidence(predicate.polarity);
          properties.resetValue = evidence(extracted.constant.text); resetConstant = extracted.constant; value = extracted.data;
        }
      }
      if (value?.kind === "procedural-branch") {
        const thenHolds = same(value.thenValue, hold), elseHolds = same(value.elseValue, hold);
        if (thenHolds !== elseHolds) {
          const predicate = controlPredicate(value.condition, resolver, probeConstant);
          const enable = predicate?.connection || (thenHolds ? unary("!", value.condition) : unary("!", unary("!", value.condition)));
          const polarity = predicate ? (thenHolds ? invertPolarity(predicate.polarity) : predicate.polarity) : "active-high";
          controls.push({ name: "EN", role: "enable", connection: enable });
          properties.enablePolarity = evidence(polarity); value = thenHolds ? value.elseValue : value.thenValue;
        }
      }
      if (properties.resetKind && properties.enablePolarity) properties.controlPriority = evidence("reset-over-enable");
      if (resetConstant) {
        const { selfWidth, evaluationWidth, connectionWidth, signed, evaluationSigned, conversions } =
          validate(resetConstant.syntax, target.sequence.width, target);
        properties.resetValueContext = evidence({ selfWidth, evaluationWidth, connectionWidth, signed, evaluationSigned, conversions });
      }
      value = prepareDecision(value, target);
      const dataInfo = validate(value, target.sequence.width, target);
      let operatorCount = countOperators(dataInfo);
      for (const control of controls) operatorCount += countOperators(validate(control.connection, 1, target));
      const descriptor = JSON.stringify([module.name, target.key, keyFor(timing.clock.signal), timing.clock.edge,
        keyFor(value), controls.map(({ name, connection }) => [name, keyFor(connection)]), keyFor(properties)]);
      reserveDescriptor(descriptor);
      result.push({ target, value, dataInfo, properties, controls, timing, descriptor, block, operatorCount });
    }
    if (result.length) {
      const group = { descriptor: boundedJoin(result.map(({ descriptor }) => descriptor), "[", "]") };
      result.forEach((candidate) => { candidate.group = group; });
    }
    return result;

    function reserveDescriptor(descriptor) {
      descriptorText += descriptor.length;
      if (descriptorText > ALWAYS_LOWERING_LIMITS.moduleDescriptorText) {
        fail("always-lowering-budget", "Module exceeds its procedural descriptor text budget", { moduleBudget: true });
      }
    }
    function missingPath(root) {
      const cache = new WeakMap();
      const visit = (value, depth = 0) => {
        if (!value) return true;
        if (depth > ALWAYS_LOWERING_LIMITS.depth) fail("always-lowering-budget", "Derived decision paths exceed their depth budget");
        if (cache.has(value)) return cache.get(value);
        spend();
        const missing = value.kind === "procedural-branch" && (visit(value.thenValue, depth + 1) || visit(value.elseValue, depth + 1));
        cache.set(value, missing); return missing;
      };
      return visit(root);
    }
    function prepareDecision(root, target) {
      if (root?.kind !== "procedural-branch") return root;
      const pending = [root], seen = new WeakSet(), leaves = new Set();
      while (pending.length) {
        spend();
        const value = pending.pop();
        if (seen.has(value)) continue;
        seen.add(value);
        if (value.kind === "procedural-branch") pending.push(value.thenValue, value.elseValue);
        else leaves.add(value);
      }
      // Each source assignment has its own RHS type and target-width context.
      // A synthetic ternary must not make a signed shift/division unsigned or
      // widen its evaluation because another branch has a different type.
      let signed, needsBoundary = false;
      for (const value of leaves) {
        const info = validate(value, target.sequence.width, target);
        if (signed === undefined) signed = info.signed;
        needsBoundary ||= info.selfWidth !== target.sequence.width || info.evaluationWidth !== target.sequence.width || info.signed !== signed;
      }
      const cache = new WeakMap();
      const emit = (value, depth = 0) => {
        spend();
        if (depth > ALWAYS_LOWERING_LIMITS.depth) fail("always-lowering-budget", "Derived decision paths exceed their depth budget");
        if (cache.has(value)) return cache.get(value);
        const result = value.kind === "procedural-branch"
          ? { ...value, kind: "ternary", thenValue: emit(value.thenValue, depth + 1), elseValue: emit(value.elseValue, depth + 1) }
          : needsBoundary ? { kind: "assignment-context", value, width: target.sequence.width, span: value.span } : value;
        cache.set(value, result); return result;
      };
      return emit(root);
    }
    function countOperators(root) {
      const pending = [root]; let count = 0;
      while (pending.length) {
        spend();
        const node = pending.pop();
        if (node.kind === "operator") count++;
        for (const { node: child } of node.children) pending.push(child);
      }
      return count;
    }
    function rejectBlockingReadback(body, orderedTargets) {
      const byRoot = new Map();
      for (const { sequence } of orderedTargets) {
        if (!byRoot.has(sequence.rootName)) byRoot.set(sequence.rootName, []);
        byRoot.get(sequence.rootName).push([Math.min(sequence.left, sequence.right), Math.max(sequence.left, sequence.right)]);
      }
      const reads = (raw) => {
        if (!raw || typeof raw !== "object") return;
        spend();
        const value = syntax(raw), sequence = ["reference", "select"].includes(value?.kind) && resolver.getExpressionSequence(value);
        if (sequence?.kind === "reference" && !sequence.reason) {
          const intervals = byRoot.get(sequence.rootName) || [], low = Math.min(sequence.left, sequence.right), high = Math.max(sequence.left, sequence.right);
          let left = 0, right = intervals.length;
          while (left < right) {
            const middle = (left + right) >>> 1;
            if (intervals[middle][1] < low) left = middle + 1; else right = middle;
          }
          if (intervals[left]?.[0] <= high) fail("always-sequential-overwrite-unsupported",
            "Reads of a procedurally assigned interval require unsupported blocking evaluation", { target: sequence.rootName });
          return;
        }
        for (const [key, child] of Object.entries(value || {})) if (!["span", "path"].includes(key)) {
          if (Array.isArray(child)) child.forEach(reads); else if (child && typeof child === "object") reads(child);
        }
      };
      const visit = (statement) => {
        if (!statement) return;
        spend();
        if (statement.kind === "assign") reads(statement.rhsConnection);
        if (statement.kind === "if") {
          reads(statement.condition);
          const known = constantTruth(statement.condition);
          if (known !== false) visit(statement.consequent);
          if (known !== true) visit(statement.alternate);
        }
        if (statement.kind === "case") {
          reads(statement.expression);
          const selected = knownCaseBranch(statement);
          if (selected.known) visit(selected.item?.body);
          else statement.items.forEach(({ body: child }) => visit(child));
        }
        if (statement.kind === "block") statement.statements.forEach(visit);
      };
      visit(body);
    }

    function validate(value, width, target) {
      const analyzed = analyzeExpressionSemantics(syntax(value), { connectionWidth: width,
        maximumDepth: ALWAYS_LOWERING_LIMITS.depth, maximumNodes: ALWAYS_LOWERING_LIMITS.expressionNodes,
        resolveReference: resolver.getExpressionSequence,
        resolveLiteral: ({ text, span }) => makeSignalLiteral(text.replace(/\s/g, ""), span),
        evaluateConstant: (node) => resolver.parameterEnvironment.evaluate(node).value });
      spend(analyzed.nodeCount || 1);
      if (!analyzed.root || analyzed.widthStatus !== "known") fail("always-unsupported-statement", "Procedural expression cannot be resolved safely",
        { target: target.sequence.rootName, reason: analyzed.diagnostics[0]?.reason || "expression-width-unknown" });
      return analyzed.root;
    }
    function constantTruth(value) {
      const result = probeConstant(value);
      return result.status === "known" ? result.value !== 0 : null;
    }
    function caseCondition(statement, item) {
      return item.labels.map((label) => binary("===", syntax(statement.expression), syntax(label)))
        .reduce((left, right) => binary("||", left, right));
    }
    function knownCaseBranch(statement) {
      for (const item of statement.items) {
        if (item.default) continue;
        const known = constantTruth(caseCondition(statement, item));
        if (known === null) return { known: false };
        if (known) return { known: true, item };
      }
      return { known: true, item: statement.items.find((item) => item.default) };
    }
    function reduce(statement, input) {
      if (!statement) return input;
      spend();
      if (statement.kind === "assign") return new Map(input).set(targetByStatement.get(statement), syntax(statement.rhsConnection));
      if (statement.kind === "block") {
        let output = input;
        for (const child of statement.statements) output = reduce(child, output);
        return output;
      }
      if (statement.kind === "if") {
        let condition = syntax(statement.condition);
        const known = combinational ? constantTruth(condition) : null;
        if (known !== null) return reduce(known ? statement.consequent : statement.alternate, input);
        // A procedural vector condition means truth of the whole vector, never
        // truncation to its low bit at a one-bit schematic select terminal.
        if (validate(condition, null, targetList[0]).selfWidth !== 1) condition = unary("!", unary("!", condition));
        return merge(condition, reduce(statement.consequent, input), reduce(statement.alternate, input));
      }
      if (statement.kind === "case") {
        const defaultItem = statement.items.find((item) => item.default);
        let output = defaultItem ? reduce(defaultItem.body, input) : input;
        for (const item of [...statement.items].reverse()) {
          if (item.default) continue;
          const condition = caseCondition(statement, item);
          const known = combinational ? constantTruth(condition) : null;
          if (known === true) { output = reduce(item.body, input); continue; }
          if (known === false) continue;
          output = merge(condition, reduce(item.body, input), output);
        }
        return output;
      }
      return input;
    }
    function merge(condition, left, right) {
      const output = new Map();
      const predicate = block.sensitivity?.items?.length === 2 && controlPredicate(condition, resolver, probeConstant);
      const asyncControl = predicate && block.sensitivity.items.some((item) => same(item.signal, predicate.connection));
      for (const target of targetList) {
        spend();
        const thenValue = left.get(target.key), elseValue = right.get(target.key);
        output.set(target.key, !asyncControl && same(thenValue, elseValue) ? thenValue : { kind: "procedural-branch", condition, thenValue, elseValue, span: condition?.span });
      }
      return output;
    }
  }
}

function classifyTiming(block, firstDecision, resolver, same, probeConstant) {
  const items = block.sensitivity?.kind === "list" ? block.sensitivity.items : [];
  if (!items.length || items.length > 2 || items.some((item) => !["posedge", "negedge"].includes(item.edge) || !scalarReference(item.signal, resolver))) {
    fail("always-unsupported-sensitivity", "Only a scalar clock edge and optional scalar asynchronous reset are supported");
  }
  if (items.length === 1) return { clock: items[0], reset: null };
  if (same(items[0].signal, items[1].signal)) fail("always-unsupported-sensitivity", "Sensitivity items must refer to distinct signals");
  const predicate = firstDecision?.kind === "procedural-branch" && controlPredicate(firstDecision.condition, resolver, probeConstant);
  const reset = predicate && items.find((item) => same(item.signal, predicate.connection));
  if (!reset) fail("always-unsupported-sensitivity", "Asynchronous reset must be the outermost branch");
  return { clock: items.find((item) => item !== reset), reset: { ...predicate, polarity: reset.edge === "negedge" ? "active-low" : "active-high" } };
}

function extractReset(value, predicate, resolver, same, probeConstant, contextWidth) {
  if (value?.kind !== "procedural-branch") return null;
  const actual = controlPredicate(value.condition, resolver, probeConstant);
  if (!actual || !same(actual.connection, predicate.connection)) return null;
  const positive = actual.polarity === predicate.polarity;
  const constant = readConstant(positive ? value.thenValue : value.elseValue, probeConstant, contextWidth);
  return constant ? { constant, data: positive ? value.elseValue : value.thenValue } : null;
}

function scalarReference(connection, resolver) {
  const value = syntax(connection);
  if (!["reference", "select"].includes(value?.kind) || value.literal) return null;
  const sequence = resolver.getExpressionSequence(value);
  return sequence.kind === "reference" && sequence.width === 1 && !sequence.reason && withinDeclaredSignal(sequence, resolver) ? value : null;
}

function withinDeclaredSignal(sequence, resolver) {
  const declared = resolver.getExpressionSequence({ kind: "reference", rootName: sequence.rootName, name: sequence.rootName,
    ...(sequence.escapedRoot ? { escapedRoot: true, escaped: true } : {}) });
  if (declared.kind !== "reference" || !declared.width || declared.reason) return false;
  return Math.min(sequence.left, sequence.right) >= Math.min(declared.left, declared.right) &&
    Math.max(sequence.left, sequence.right) <= Math.max(declared.left, declared.right);
}

function controlPredicate(connection, resolver, probeConstant) {
  const signal = scalarReference(connection, resolver);
  if (signal) return { connection: signal, polarity: "active-high" };
  const template = findSignal(connection);
  if (!template) return null;
  const signed = resolver.getExpressionSequence(template.connection).signed === true ? "s" : "";
  const evaluateBit = (bit) => probeConstant(template.bind({ kind: "literal", text: `1'${signed}b${bit}` }));
  // A comparison can widen '~rst' or sign-extend a signed one-bit signal.
  // Infer polarity only when the typed expression distinguishes both values.
  const low = evaluateBit(0), high = evaluateBit(1);
  if (low.status !== "known" || high.status !== "known" || Boolean(low.value) === Boolean(high.value)) return null;
  return { connection: template.connection, polarity: high.value ? "active-high" : "active-low" };

  function findSignal(raw) {
    const value = syntax(raw), reference = scalarReference(value, resolver);
    if (reference) return { connection: reference, bind: (literal) => literal };
    if (value?.kind === "unary" && ["!", "~"].includes(value.operator)) return bindOperand("value");
    if (value?.kind === "binary" && ["==", "!=", "===", "!=="].includes(value.operator)) {
      for (const [operand, constant] of [["left", "right"], ["right", "left"]]) {
        if (probeConstant(value[constant]).status !== "known") continue;
        const template = bindOperand(operand);
        if (template) return template;
      }
    }
    return null;

    function bindOperand(key) {
      const child = findSignal(value[key]);
      return child && { connection: child.connection, bind: (literal) => ({ ...value, [key]: child.bind(literal) }) };
    }
  }
}

function readConstant(connection, probeConstant, contextWidth) {
  const value = syntax(connection);
  if (value?.kind === "literal") {
    const text = String(value.text).replace(/\s/g, ""), facts = makeSignalLiteral(text, value.span);
    return facts.width && !facts.reason ? { text, syntax: value } : null;
  }
  const result = probeConstant(value, { contextWidth });
  return result?.status === "known" ? { text: String(result.value), syntax: value } : null;
}

function makeCell({ target, value, dataInfo, properties, controls, timing, descriptor, block, group, operatorCount }, instance, ambiguousOccurrence) {
  const width = target.sequence.width;
  const definitions = [{ name: "D", role: "data", connection: value, width },
    { name: "CLK", role: "clock", connection: timing.clock.signal, width: 1 },
    ...controls.map((control) => ({ ...control, width: 1 })),
    { name: "Q", role: "result", direction: "output", connection: target.connection, width }];
  const ports = definitions.map(({ name, role, direction = "input", width: portWidth }) => ({ name, role, roleSource: "rtl-always", direction,
    expectedDirection: direction, formalWidth: portWidth, actualWidth: name === "D" ? dataInfo.selfWidth : portWidth,
    selfWidth: name === "D" ? dataInfo.selfWidth : portWidth, evaluationWidth: name === "D" ? dataInfo.evaluationWidth : portWidth,
    connectionWidth: portWidth, widthStatus: "known", signed: name === "D" ? dataInfo.signed : role === "result" ? target.sequence.signed : false,
    ...(name === "D" ? { actualSigned: dataInfo.signed, evaluationSigned: dataInfo.evaluationSigned,
      formalSigned: target.sequence.signed, conversions: dataInfo.conversions } : {}) }));
  const pins = definitions.map(({ name, connection }) => {
    const original = syntax(connection), wiring = name === "Q" || name !== "D" && ["reference", "literal", "select"].includes(original?.kind);
    const resolved = wiring ? original : { kind: "unsupported", expression: original, span: original?.span };
    return { pin: name, pinDisplayName: name, connection: resolved,
      ...(resolved.name ? { net: resolved.name, netDisplayName: resolved.displayName } : {}) };
  });
  const source = { kind: "always", alwaysKind: block.kind, target: target.name, structuralId: instance,
    groupId: group.id, operatorCount,
    syntaxPath: "body", span: target.span, ownerSpan: block.span, descriptor, ...(ambiguousOccurrence ? { ambiguousOccurrence: true } : {}) };
  const info = { family: "DFF", op: "dff", symbol: "DFF", origin: "expression", provenance: "rtl", semanticSource: "rtl-always",
    semanticConfidence: "language-defined", semanticProfileId: "verilog.rtl-always.v1", cellClass: "operator", interfaceStatus: "verified",
    widthStatus: "known", selfWidth: width, evaluationWidth: width, connectionWidth: width, signed: target.sequence.signed,
    evaluationSigned: target.sequence.signed, signedSource: "variable-declaration", properties, ports, source, diagnostics: [] };
  return { type: "RTL_DFF", typeDisplayName: "RTL DFF", instance, instanceDisplayName: target.name, pins, span: block.span,
    origin: "always", expressionOperator: info, alwaysOperator: info, declarationOccurrence: source };
}

// Fingerprint actual signal intervals, rather than comparing parser-specific
// reference spellings. Memoized keys and explicit text budgets bound DAG growth.
function createStructuralKey(resolver, spend) {
  const cache = new WeakMap();
  let cachedText = 0;
  return key;
  function key(raw, depth = 0) {
    const value = syntax(raw);
    if (value === null || value === undefined) return "null";
    if (typeof value !== "object") return JSON.stringify(value);
    if (cache.has(value)) return cache.get(value);
    spend();
    if (depth > ALWAYS_LOWERING_LIMITS.depth) fail("always-lowering-budget", "Derived decision tree exceeds its depth budget");
    const sequence = ["reference", "select"].includes(value.kind) && resolver.getExpressionSequence(value);
    let result;
    if (sequence?.kind === "reference" && !sequence.reason) {
      result = JSON.stringify(["signal", sequence.rootName, sequence.left, sequence.right, sequence.scalar, sequence.escapedRoot]);
    } else {
      const parts = [];
      for (const name of Object.keys(value).sort(compareText)) if (!["span", "displayName", "rootDisplayName", "path", "text"].includes(name) || name === "text" && value.kind === "literal") {
        const child = value[name];
        const item = Array.isArray(child) ? boundedJoin(child.map((entry) => key(entry, depth + 1)), "[", "]") : key(child, depth + 1);
        parts.push(JSON.stringify(name) + ":" + item);
      }
      result = boundedJoin(parts, "{", "}");
    }
    if (result.length > ALWAYS_LOWERING_LIMITS.fingerprintLength) fail("always-lowering-budget", "Derived decision fingerprint exceeds its text budget");
    cachedText += result.length;
    if (cachedText > ALWAYS_LOWERING_LIMITS.fingerprintCacheText) fail("always-lowering-budget", "Derived decision fingerprints exceed their cache text budget");
    cache.set(value, result); return result;
  }
}

function boundedJoin(parts, first, last) {
  if (parts.reduce((sum, part) => sum + part.length + 1, 2) > ALWAYS_LOWERING_LIMITS.fingerprintLength) {
    fail("always-lowering-budget", "Derived decision fingerprint exceeds its text budget");
  }
  return first + parts.join(",") + last;
}
function syntax(value) {
  if (value === null || value === undefined) return null;
  if (value.kind === "unsupported" && value.expression) return syntax(value.expression);
  if (value.kind === "group") return syntax(value.value);
  if (value.kind === "reference" && value.literal) return { kind: "literal", text: value.name, span: value.span };
  return value;
}
function reference(name, displayName = name, span, escapedRoot = false) {
  return { kind: "reference", name, rootName: name, displayName, ...(escapedRoot ? { escapedRoot: true, escaped: true } : {}), span };
}
function evidence(value) { return { value, source: "rtl-always" }; }
function invertPolarity(value) { return value === "active-low" ? "active-high" : "active-low"; }
function unary(operator, value) { return { kind: "unary", operator, value, span: value?.span }; }
function binary(operator, left, right) { return { kind: "binary", operator, left, right, span: left?.span }; }
function reservePrefix(names) {
  const root = "@always";
  let length = 0;
  for (const name of names) if (name?.startsWith(root)) length = Math.max(length, /^_*\//.exec(name.slice(root.length))?.[0].length || 0);
  return root + "_".repeat(length);
}
function structuralHash(value) {
  let left = 0x811c9dc5, right = 0x9e3779b9;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index); left = Math.imul(left ^ code, 0x01000193); right = Math.imul(right ^ code, 0x85ebca6b);
  }
  return `${(left >>> 0).toString(36)}-${(right >>> 0).toString(36)}`;
}
function compareText(left, right) { return left < right ? -1 : left > right ? 1 : 0; }
function fail(code, message, details = {}) { throw new AlwaysLoweringFailure(code, message, details); }
class AlwaysLoweringFailure extends Error {
  constructor(code, message, details = {}) { super(message); this.code = code; this.details = details; }
}
