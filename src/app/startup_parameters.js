// Debug is a page capability, independent of which workspace should open.
export function startupParameters(search) {
  const parameters = new URLSearchParams(search || "");
  parameters.delete("debug");
  return parameters;
}
