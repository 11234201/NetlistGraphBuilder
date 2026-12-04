// Failure fallback is a bounded operation policy, not an unknown-ID default.
export const DEFAULT_LAYOUT_PROVIDER_ID = "native-layered";
export const FALLBACK_LAYOUT_PROVIDER_ID = "elk-layered";

export function isLayoutProviderId(providerId) {
  return providerId === DEFAULT_LAYOUT_PROVIDER_ID || providerId === FALLBACK_LAYOUT_PROVIDER_ID;
}

export function getNextLayoutProviderId(providerId) {
  if (providerId === DEFAULT_LAYOUT_PROVIDER_ID) return FALLBACK_LAYOUT_PROVIDER_ID;
  return null;
}
