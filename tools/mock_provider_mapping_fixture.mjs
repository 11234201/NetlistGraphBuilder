import { normalizeProviderResult } from "../src/contracts/data_provider.js";
import { normalizeCellMapping, normalizeSnapshotScope } from "../src/contracts/provider_snapshot.js";

const moduleName = "mapping_top";
const identity = canonicalId => ({ canonicalId, displayName: canonicalId, escaped: false });
const declaration = canonicalId => ({ ...identity(canonicalId), range: null, signalSpan: null });
const signal = canonicalId => ({ ...identity(canonicalId), kind: "reference", signalSpan: null });
const fault = (code, message) => Object.assign(new Error(message), { code });
const connection = (cellId, pinId, net) => ({ cellId, pinId, signal: signal(net) });

// Optional fixture only: the default Mock graph and its revisions are unchanged.
// Every changed branch has a real independent output. keep remains first so
// the normal Mock timing overlay follows a -> keep/Y -> y at both revisions.
export function createMockMappingModule(revision, designId = "mock-chip") {
  if (![1, 2].includes(revision)) throw fault("STALE_REVISION", "Mapping fixture revision is unavailable");
  const cells = [], connections = [];
  function add(name, type, inputs, output) {
    const pins = [...inputs.map((_, index) => ({ ...identity(index === 0 ? "A" : "B"), direction: "input", range: null })),
      { ...identity("Y"), direction: "output", range: null }];
    cells.push({ ...identity(name), type, isHinst: false, moduleName: null, parameterBinding: [], pins });
    inputs.forEach((net, index) => connections.push(connection(name, index === 0 ? "A" : "B", net)));
    connections.push(connection(name, "Y", output));
  }
  add("keep", "BUF", ["a"], "y");
  if (revision === 1) add("gone", "BUF", ["a"], "y_removed");
  else add("fresh", "BUF", ["b"], "y_added");
  add("swap", revision === 1 ? "BUF" : "INV", ["a"], "y_swap");
  add("wire", "BUF", [revision === 1 ? "a" : "b"], "y_wire");
  if (revision === 1) {
    add("split0", "BUF", ["a"], "n_split"); add("split1", "BUF", ["n_split"], "y_structure");
  } else {
    add("merge0", "AND", ["a", "b"], "n_merge0"); add("merge1", "OR", ["a", "b"], "n_merge1");
    add("merge2", "XOR", ["n_merge0", "n_merge1"], "y_structure");
  }
  const inputNames = ["a", "b"], outputs = ["y", "y_added", "y_removed", "y_swap", "y_wire", "y_structure"];
  return normalizeProviderResult("design.getModuleGraph", { ...identity(moduleName), designId, sourceRevision: revision,
    rootModuleName: moduleName, occurrencePath: [], parameterBinding: [],
    ports: [...inputNames.map(name => ({ ...declaration(name), direction: "input" })),
      ...outputs.map(name => ({ ...declaration(name), direction: "output" }))],
    nets: [...inputNames, ...outputs, "n_split", "n_merge0", "n_merge1"].map(declaration),
    cells, connections, assigns: [], diagnostics: [] });
}

export function createMockCellMapping(fromScope, toScope) {
  const from = normalizeSnapshotScope(fromScope), to = normalizeSnapshotScope(toScope);
  if (from.designId !== to.designId || [from, to].some(scope => scope.moduleName !== moduleName ||
      scope.rootModuleName !== moduleName || scope.occurrencePath.length))
    throw fault("OBJECT_NOT_FOUND", "Mapping fixture scope is unavailable");
  for (const scope of [from, to]) if (![1, 2].includes(scope.sourceRevision))
    throw fault("STALE_REVISION", "Mapping fixture revision is unavailable");
  const ref = (name, scope) => ({ ...identity(name), kind: "cell", moduleName: scope.moduleName,
    occurrencePath: [...scope.occurrencePath], signalSpan: null });
  let groups;
  if (from.sourceRevision === to.sourceRevision) {
    groups = createMockMappingModule(from.sourceRevision, from.designId).cells.map(cell => ({ id: "identity:" + cell.canonicalId,
      from: [ref(cell.canonicalId, from)], to: [ref(cell.canonicalId, to)] }));
  } else {
    const forward = [
      { id: "stable-keep", from: ["keep"], to: ["keep"] },
      { id: "added", from: [], to: ["fresh"], change: "added" },
      { id: "removed", from: ["gone"], to: [], change: "removed" },
      { id: "replaced", from: ["swap"], to: ["swap"], change: "replaced" },
      { id: "rewired", from: ["wire"], to: ["wire"], change: "rewired" },
      { id: "restructured", from: ["split0", "split1"], to: ["merge0", "merge1", "merge2"], change: "restructured" }
    ];
    const reverse = from.sourceRevision === 2;
    groups = forward.map(group => ({ id: group.id,
      from: (reverse ? group.to : group.from).map(name => ref(name, from)),
      to: (reverse ? group.from : group.to).map(name => ref(name, to)),
      ...(group.change && { change: reverse && group.change === "added" ? "removed" : reverse && group.change === "removed" ? "added" : group.change }) }));
  }
  return normalizeCellMapping({ version: 1, from, to, groups });
}
