// Source spelling is presentation data. Apply it only after canonical identities
// and comment mappings have been established, never as a normalization key.
export function formatBlifSourceName(name) {
  let start = name.length;
  while (start > 0 && name[start - 1] >= "0" && name[start - 1] <= "9") start--;
  if (start === name.length || (start === 1 && /^[A-Za-z]$/.test(name[0]))) return name;
  return name.slice(start);
}

export function applyBlifDisplayNames(model) {
  const nodes = model.nodes.map((node) => {
    if (node.kind === "constant") return node;
    // Folded BUF/NOT names may sort before the real definition. Generated XOR
    // helpers have their own explicit spelling and must not impersonate a source.
    const definition = node.sourceRefs.find((ref) => !ref.alias && !ref.generatedFor);
    const generated = definition ? null : node.sourceRefs.find((ref) => !ref.alias && ref.generatedFor);
    const label = definition ? formatBlifSourceName(definition.id) : generated?.label || node.label;
    return label === node.label ? node : { ...node, label };
  });
  return { ...model, nodes };
}
