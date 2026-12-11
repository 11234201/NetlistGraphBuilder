// Only an archive camera lacking frame metadata has this canonical intent.
// It is transient computation input, never a preference or persisted field.
export function legacyJoinPlacementForSession(session) {
  return Boolean(session) && session.viewportFrame === undefined;
}
