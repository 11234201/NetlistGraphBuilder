import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGzip, gzip } from "node:zlib";

const compress = promisify(gzip);
const threshold = 1024;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const tag = bytes => '"' + digest(bytes) + '"';
const version = info => [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");

function workQueue(concurrency, maximumPending) {
  const queue = [];
  let active = 0;
  function run(task) {
    if (active >= concurrency && queue.length >= maximumPending)
      return Promise.reject(Object.assign(new Error("HTTP response preparation capacity reached"), {code:"HTTP_CAPACITY", status:503}));
    return new Promise((resolve, reject) => {
      const start = () => {
        active++;
        Promise.resolve().then(task).then(resolve, reject).finally(() => { active--; queue.shift()?.(); });
      };
      if (active < concurrency) start(); else queue.push(start);
    });
  }
  return {run, stats:() => ({active, queued:queue.length})};
}

// Identity is available unless explicitly excluded. A named coding overrides '*'.
export function responseEncoding(header, size) {
  const values = new Map();
  for (const part of String(header || "").split(",")) {
    const [rawName, ...parameters] = part.trim().toLowerCase().split(";");
    const name = rawName.trim();
    if (!name) continue;
    let quality = 1;
    for (const parameter of parameters) {
      const match = /^\s*q\s*=\s*(.*?)\s*$/.exec(parameter);
      if (match) quality = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(match[1]) ? Number(match[1]) : 0;
    }
    values.set(name, quality);
  }
  const zipped = values.get("gzip") ?? values.get("*") ?? 0;
  const identity = values.get("identity") ?? (values.get("*") === 0 ? 0 : 1);
  if (zipped > 0 && (size >= threshold || identity === 0) &&
      (!values.has("identity") || zipped >= identity)) return "gzip";
  return identity > 0 ? "identity" : zipped > 0 ? "gzip" : null;
}

export function matchesEtag(header, etag) {
  return String(header || "").split(",").some(value => {
    const candidate = value.trim();
    return candidate === "*" || candidate.replace(/^W\//, "") === etag.replace(/^W\//, "");
  });
}

// Shared across static files and JSON responses; both retained bytes and queued
// compression/read work are bounded. In-flight readers of an evicted entry stay valid.
export function createHttpResponses({ maximumBytes = 16 * 1024 * 1024, maximumFileBytes = 4 * 1024 * 1024,
  maximumEntries = 128, concurrency = 4, maximumPending = 64, compressBytes = compress } = {}) {
  const cache = new Map(), preparing = workQueue(concurrency, maximumPending), streaming = workQueue(2, 16);
  const run = preparing.run;
  let retained = 0;
  function retain(key, record) {
    if (cache.has(key)) retained -= cache.get(key).weight;
    cache.delete(key);
    record.weight = record.body.length + (record.zipped?.body.length || 0);
    if (record.weight > maximumBytes) return;
    cache.set(key, record); retained += record.weight;
    while (retained > maximumBytes || cache.size > maximumEntries) {
      const oldest = cache.keys().next().value;
      retained -= cache.get(oldest).weight; cache.delete(oldest);
    }
  }
  async function recordFor(path, info) {
    const stamp = version(info);
    return run(async () => {
        const source = await open(path, "r");
        let body;
        try {
          body = Buffer.alloc(info.size);
          let offset = 0;
          while (offset < body.length) {
            const {bytesRead} = await source.read(body, offset, body.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          if (version(await source.stat()) !== stamp || offset !== info.size)
            throw Object.assign(new Error("Static asset changed while reading"), {code:"ASSET_CHANGED"});
        } finally { await source.close(); }
        // Source checkouts are mutable. Even ctime/mtime can collide for two
        // writes in one filesystem tick, so validate bytes before reusing gzip.
        const etag = tag(body), key = path + "\0" + etag;
        const previous = cache.get(key);
        if (previous) { cache.delete(key); cache.set(key, previous); return {key, record:previous}; }
        const record = {body, etag};
        retain(key, record);
        return {key, record};
      });
  }
  async function representation(key, record, encoding) {
    if (encoding === "identity") return record;
    if (!record.zipped) {
      record.compressing ||= run(async () => {
        const body = await compressBytes(record.body);
        record.zipped = {body, etag:tag(body)};
        if (cache.get(key) === record) retain(key, record);
        return record.zipped;
      }).finally(() => { delete record.compressing; });
      return record.compressing;
    }
    return record.zipped;
  }
  function headers(type, encoding, cacheControl) {
    return {"content-type":type, "cache-control":cacheControl, "vary":"Accept-Encoding",
      ...(encoding === "gzip" && {"content-encoding":"gzip"})};
  }
  function unacceptable(response, cacheControl = "no-cache") {
    response.writeHead(406, {"vary":"Accept-Encoding", "cache-control":cacheControl, "content-length":0}); response.end();
  }
  async function sendFile(request, response, path, info, type) {
    const encoding = responseEncoding(request.headers["accept-encoding"], info.size);
    if (!encoding) { unacceptable(response); return; }
    const fields = headers(type, encoding, "no-cache");
    if (info.size > maximumFileBytes) {
      // A live large file cannot be validated by hashing and reopening: even
      // identical timestamps can conceal a rewrite. Stream one open descriptor
      // without a validator/length, and never store the mutable representation.
      fields["cache-control"] = "no-store";
      await streaming.run(async () => {
        if (response.destroyed) return;
        const source = await open(path, "r");
        try {
          response.writeHead(200, fields);
          if (request.method === "HEAD") { response.end(); return; }
          const stream = source.createReadStream();
          if (encoding === "gzip") await pipeline(stream, createGzip(), response);
          else await pipeline(stream, response);
        } finally { await source.close(); }
      });
      return;
    }
    const {key, record} = await recordFor(path, info);
    const selected = await representation(key, record, encoding);
    const body = selected.body; fields.etag = selected.etag;
    if (response.destroyed) return;
    if (matchesEtag(request.headers["if-none-match"], fields.etag)) {
      response.writeHead(304, fields); response.end(); return;
    }
    fields["content-length"] = body.length;
    response.writeHead(200, fields);
    response.end(request.method === "HEAD" ? undefined : body);
  }
  async function sendJson(request, response, value, status = 200) {
    // Admit the whole preparation before allocating serialized bytes. Queued or
    // rejected requests must not each retain a second, potentially large copy.
    await run(async () => {
      if (response.destroyed) return;
      const body = Buffer.from(JSON.stringify(value));
      const encoding = responseEncoding(request.headers["accept-encoding"], body.length);
      if (!encoding) { unacceptable(response, "no-store"); return; }
      const output = encoding === "gzip" ? await compressBytes(body) : body;
      if (response.destroyed) return;
      response.writeHead(status, {...headers("application/json; charset=utf-8", encoding, "no-store"), "content-length":output.length});
      response.end(request.method === "HEAD" ? undefined : output);
    });
  }
  return {sendFile, sendJson, stats:() => ({entries:cache.size, bytes:retained, ...preparing.stats(), streaming:streaming.stats()})};
}

export const httpResponses = createHttpResponses();
