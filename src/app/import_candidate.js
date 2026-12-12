import { createWorkspaceServices } from "./workspace_services.js";
import { importArchivedViewport } from "./view_state_import.js";
import { restoreSessionNavigation } from "./session_view_restore.js";
import { shouldUseSearchFirst } from "../domains/netlist/netlist_graph_projection.js";
import { normalizeViewQuery } from "../contracts/view_query.js";

// Unpublished documents have their own job/session scope. The live document,
// history and both old Compare jobs remain independent of this candidate.
function detachedScope(document, modules) {
  const { documents, viewSessions, workspaceExecution } = createWorkspaceServices();
  documents.open(document);
  const sessions = new Map(Object.entries(modules).map(([side, module]) => [side, viewSessions.create({
    documentId: document.documentId, domainId: document.domainId, unitId: module.name,
    sessionId: side === "single" ? "single:primary" : "compare:" + side
  })]));
  return { workspaceExecution, importSession: side => sessions.get(side) };
}

function sourceScope(document, sourceIdentity, sessionId) {
  const { documentId, sourceRevision } = document;
  return { document, moduleLibrary: document.model.modules,
    artifactIdentity: { documentId, sourceRevision, sourceIdentity, sessionId } };
}

export function prepareDesignCandidate({ document, sourceIdentity, module, restore, timing, layoutPolicy, query, commit }) {
  const display = { ...query, viewMode: shouldUseSearchFirst(module) ? "search-first" : "whole",
    showPath: null, focusedRootNodeIds: [], coneRootNodeId: null, activeFocusedRootNodeId: null };
  const apply = patch => Object.assign(display, patch);
  restoreSessionNavigation(restore, { importNavigation: apply, importQuery: apply });
  const { viewport, viewportFrame } = importArchivedViewport(restore || {});
  return {
    ...detachedScope(document, { single: module }), commit,
    viewportData: { transform: viewport, viewportFrame },
    single: { ...sourceScope(document, sourceIdentity, "single"), module,
      ...display, ...normalizeViewQuery(display), timing, timingBadgeChoices: {}, timingBadgePositions: {},
      layoutPolicy, legacyJoinPlacement: viewportFrame === undefined,
      graphOverrides: { nodeProperties: {}, cellPinDirections: {}, ...(restore?.unroutedNets && { unroutedNets: restore.unroutedNets }) },
      nodeSizes: new Map(), nodePositions: new Map(),
      occurrenceRootModuleName: restore?.occurrenceContext?.rootModuleName || null,
      occurrencePath: restore?.occurrenceContext?.occurrencePath || null }
  };
}

export function prepareMergeCandidate({ document, sourceIdentity, left, right, pair, commit }) {
  const scope = sourceScope(document, sourceIdentity, "compare");
  return { ...detachedScope(document, { left, right }), ...pair, commit,
    compare: { ...pair.compare, ...scope, sideDocuments: { left: document, right: document },
      sideModuleLibraries: { left: scope.moduleLibrary, right: scope.moduleLibrary },
      sideArtifactIdentities: { left: scope.artifactIdentity, right: scope.artifactIdentity } } };
}

export function parseInput(run, accept, reject) {
  let value;
  try { value = run(); }
  catch (error) { return reject(error); }
  return value?.then ? value.then(accept, reject) : accept(value);
}
