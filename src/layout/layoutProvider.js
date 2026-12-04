import { ELK_LAYOUT_PROVIDER_ID, ElkLayoutProvider } from "./elkLayoutProvider.js";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "./providerDefaults.js";
import {
  NATIVE_LAYERED_LAYOUT_PROVIDER_ID,
  NativeLayeredLayoutProvider
} from "./anchor_layout_provider.js";

const providers = new Map([
  [NATIVE_LAYERED_LAYOUT_PROVIDER_ID, new NativeLayeredLayoutProvider({ profile: "anchor" })],
  [ELK_LAYOUT_PROVIDER_ID, new ElkLayoutProvider()]
]);

export function getLayoutProvider(providerId = DEFAULT_LAYOUT_PROVIDER_ID) {
  const provider = providers.get(providerId);
  if (provider) return provider;
  throw Object.assign(new Error(providerId === "simple-layered"
    ? "Simple layout has been retired; choose AnchorLayered or ELK"
    : `Unsupported layout provider: ${String(providerId)}`), {
    code: "LAYOUT_PROVIDER_UNSUPPORTED", providerId,
    availableProviderIds: [...providers.keys()]
  });
}

export function listLayoutProviders() {
  return [...providers.values()].map(({ id, label }) => ({ id, label }));
}
