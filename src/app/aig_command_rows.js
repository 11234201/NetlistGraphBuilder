// Keep the default protocol intact. Compact responses carry enough evidence
// for search open, without serializing the index or every folded alias.
export function compactAigRow(row, scope) {
  const { id, kind, label, detail, canFocus, outsidePath, bindings = [] } = row;
  return {
    id, kind, label, detail, canFocus, outsidePath,
    documentId: scope.documentId, sourceRevision: scope.sourceRevision, graphId: scope.graphId,
    bindings: bindings.slice(0, 1), bindingCount: bindings.length,
    sourceCount: row.sourceRefs?.length || 0, mappingCount: row.nameMappings?.length || 0
  };
}
