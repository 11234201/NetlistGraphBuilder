// A saved definition and two live occurrences can share both module names.
// Use the same scope decision when preparing a pair and committing it.
export function hasLiveInstances({ compare, document }) {
  return Boolean(document?.model?.provider && ["left", "right"].some(side =>
    compare.occurrenceContexts?.[side]?.occurrencePath?.length));
}

export function comparePairChanged(state, left, right) {
  const { compare } = state;
  return compare.leftModuleName !== left || compare.rightModuleName !== right ||
    (!compare.active && hasLiveInstances(state));
}
