import { PROVIDER_SNAPSHOT_EXTENSION_PROTOCOL, normalizeSnapshotExtensionParams } from "../src/contracts/provider_snapshot_extension.js";
import { createMockCellMapping } from "./mock_provider_mapping_fixture.mjs";

const designId = "mock-chip";
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

// Metadata is produced from each retained model, never by relabelling latest info.
export function createMockSnapshotExtension({ snapshots, currentRevision, enabled }) {
  const metadata = new Map([...snapshots].map(([revision, model]) => [revision, Object.freeze({
    designId, sourceRevision: revision, topModules: Object.freeze(["top", "large", ...(enabled ? ["mapping_top"] : [])]),
    moduleCount: model.size, updatedAt: `2026-12-11T00:00:0${revision}Z`
  })]));
  function info(revision = currentRevision()) {
    if (revision > currentRevision() || !metadata.has(revision)) fail("STALE_REVISION", "Requested snapshot is unavailable");
    return metadata.get(revision);
  }
  function validateScope(scope) {
    if (scope.designId !== designId) fail("OBJECT_NOT_FOUND", "Snapshot design is unavailable");
    info(scope.sourceRevision);
    const model = snapshots.get(scope.sourceRevision);
    let module = model.get(scope.rootModuleName);
    for (const component of scope.occurrencePath) {
      const instance = module?.cells.find(cell => cell.isHinst && cell.canonicalId === component);
      module = instance && model.get(instance.moduleName);
    }
    if (module?.canonicalId !== scope.moduleName) fail("OBJECT_NOT_FOUND", "Snapshot occurrence is unavailable");
  }
  function dispatch(method, value) {
    if (!enabled) fail("OBJECT_NOT_FOUND", "Snapshot extension is unavailable");
    const params = normalizeSnapshotExtensionParams(method, value);
    if (method === "design.getRevisionMapping") {
      validateScope(params.from); validateScope(params.to);
      return { protocol: PROVIDER_SNAPSHOT_EXTENSION_PROTOCOL, mapping: createMockCellMapping(params.from, params.to) };
    }
    if (params.designId !== designId) fail("OBJECT_NOT_FOUND", "Snapshot design is unavailable");
    const head = currentRevision(), revisions = [...metadata.keys()].filter(revision => revision <= head).sort((a, b) => a - b);
    let offset = 0;
    if (params.cursor !== null) {
      if (!/^[1-9][0-9]{0,15}\.[0-9]{1,6}$/.test(params.cursor)) fail("OBJECT_NOT_FOUND", "Snapshot cursor is unavailable");
      const [generation, index] = params.cursor.split(".").map(Number);
      if (!Number.isSafeInteger(generation) || generation !== head) fail("STALE_REVISION", "Snapshot catalogue changed during pagination");
      if (!Number.isSafeInteger(index) || index < 0 || index >= revisions.length) fail("OBJECT_NOT_FOUND", "Snapshot cursor is unavailable");
      offset = index;
    }
    const selected = revisions.slice(offset, offset + params.limit), next = offset + selected.length;
    return { protocol: PROVIDER_SNAPSHOT_EXTENSION_PROTOCOL, designId, currentRevision: head,
      snapshots: selected.map(revision => ({ info: info(revision), sourcePass: revision === 1 ? "mock.initial" : "mock.eco" })),
      truncated: next < revisions.length, nextCursor: next < revisions.length ? `${head}.${next}` : null };
  }
  return Object.freeze({ info, dispatch });
}
