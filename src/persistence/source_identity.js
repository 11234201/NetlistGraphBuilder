export function createSourceIdentity(name, source) {
  const size = sourceSize(source);
  return Object.freeze({
    name: String(name || "source"),
    size,
    fingerprint: fingerprintSource(source)
  });
}

const localFiles = new WeakMap(), localIdentities = new WeakMap(), localRefs = new WeakSet();
const combined = "files-v1:";

function invalidFile() {
  throw Object.assign(new TypeError("Invalid design source reference"), { code: "netlist.invalid-source" });
}

// Only these fields survive an import. A host reference identifies a file
// for reauthorization, never a path, a credential, or a Worker result.
export function designSourceRef(file) {
  if (localRefs.has(file)) return file;
  if (typeof file?.name !== "string" || !file.name) invalidFile();
  const { name } = file;
  if (!Object.hasOwn(file, "serverRef")) {
    if (typeof file.text !== "string" || Object.hasOwn(file, "parsed") || Object.hasOwn(file, "identity")) invalidFile();
    const ref = Object.freeze({ name, text: file.text });
    localRefs.add(ref);
    return ref;
  }
  const { serverRef, identity } = file;
  if (typeof serverRef !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(serverRef) ||
      /[/\\\0\r\n]/.test(name) || name === "." || name === ".." || Object.hasOwn(file, "text") ||
      identity?.name !== name || !Number.isSafeInteger(identity.size) || identity.size < 0 ||
      typeof identity.fingerprint !== "string" || !/^fnv1a32:[a-f0-9]{8}$/.test(identity.fingerprint) ||
      (Object.hasOwn(file, "size") && file.size !== identity.size)) invalidFile();
  return Object.freeze({ name, identity: Object.freeze({ name, size: identity.size, fingerprint: identity.fingerprint }), serverRef });
}

function fileIdentity(file) {
  if (localIdentities.has(file)) return localIdentities.get(file);
  const ref = designSourceRef(file);
  if (ref.identity) return ref.identity;
  const identity = createSourceIdentity(ref.name, ref.text);
  if (Object.isFrozen(file)) localIdentities.set(file, identity);
  return identity;
}

export function createDesignSourceIdentity(label, files) {
  if (!Array.isArray(files) || !files.length) invalidFile();
  const parts = Array.from(files, fileIdentity);
  const name = String(label || "source");
  if (parts.length === 1) return Object.freeze({ ...parts[0], name });
  const size = parts.reduce((sum, item) => sum + item.size, 0);
  if (!Number.isSafeInteger(size)) invalidFile();
  // JSON tuples preserve order and delimit names even when they contain
  // control characters. Only file metadata is joined, never the input texts.
  const payload = JSON.stringify(parts.map(item => [item.name.split(/[\\/]/).at(-1), item.size, item.fingerprint]));
  const identity = Object.freeze({ name, size, fingerprint: combined + fingerprintSource(payload) });
  if (files.every(file => !file.serverRef)) localFiles.set(identity, files.map(file => designSourceRef(file)));
  return identity;
}

// Only for validating older, all-local Golden files and Session archives.
export function legacyDesignSourcePayload(files, singleSource) {
  if (files.length <= 1) return singleSource;
  if (!files.every(file => typeof file.text === "string" && !file.serverRef)) invalidFile();
  return files.map(file => file.name + "\u0000" + file.text).join("\u0001");
}

export function normalizeSourceIdentity(value, fallbackName = "source", fallbackSource = null) {
  const hasFallbackSource = typeof fallbackSource === "string" || fallbackSource instanceof Uint8Array;
  const fallback = hasFallbackSource
    ? createSourceIdentity(fallbackName, fallbackSource)
    : Object.freeze({ name: String(fallbackName || "source"), size: 0 });
  if (!value || typeof value !== "object" || Array.isArray(value)) return fallback;
  const size = Number(value.size);
  const fingerprint = typeof value.fingerprint === "string" && value.fingerprint
    ? value.fingerprint
    : hasFallbackSource ? fallback.fingerprint : null;
  return Object.freeze({
    name: String(value.name || fallback.name),
    size: Number.isInteger(size) && size >= 0 ? size : fallback.size,
    ...(fingerprint ? { fingerprint } : {})
  });
}

export function sourceIdentitiesMatch(left, right) {
  if (right?.fingerprint?.startsWith(combined) && left?.fingerprint !== right.fingerprint) {
    const files = localFiles.get(right);
    return Boolean(files && left?.fingerprint?.startsWith("fnv1a32:") &&
      left.fingerprint === fingerprintSource(legacyDesignSourcePayload(files)));
  }
  if (!left || !right) return true;
  if (left.fingerprint && right.fingerprint) return left.fingerprint === right.fingerprint;
  return left.name === right.name && (left.size === null || right.size === null || left.size === right.size);
}

function sourceSize(source) {
  if (source instanceof Uint8Array) return source.byteLength;
  return String(source || "").length;
}

function fingerprintSource(source) {
  let hash = 0x811c9dc5;
  if (source instanceof Uint8Array) {
    for (const value of source) hash = Math.imul(hash ^ value, 0x01000193);
  } else {
    const text = String(source || "");
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      hash = Math.imul(hash ^ (code & 0xff), 0x01000193);
      hash = Math.imul(hash ^ (code >>> 8), 0x01000193);
    }
  }
  return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
