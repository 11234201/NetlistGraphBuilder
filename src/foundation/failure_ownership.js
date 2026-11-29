// Operation-managed objects report failures through their operation boundary.
// Weak ownership also covers late events after cancellation without retaining
// detached resources or suppressing failures on unrelated objects.
const owners = new WeakSet();
const locations = new WeakMap();

export function markFailureOwned(object) { owners.add(object); }
export function hasFailureOwner(object) { return owners.has(object); }

// Script evaluation errors target the window, not the managed script element.
// Own the exact URL only while loading; later unrelated errors stay observable.
export function ownFailureLocation(scope, fileName) {
  let entries = locations.get(scope);
  if (!entries) { entries = new Map(); locations.set(scope, entries); }
  entries.set(fileName, (entries.get(fileName) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = entries.get(fileName) - 1;
    if (count) entries.set(fileName, count);
    else entries.delete(fileName);
    if (entries.size === 0) locations.delete(scope);
  };
}

export function hasFailureLocationOwner(scope, fileName) {
  return locations.get(scope)?.has(fileName) || false;
}
