export function debugEditingUrl(url) {
  const entry = new URL(url);
  entry.searchParams.set("debug", "1");
  return entry.href;
}
