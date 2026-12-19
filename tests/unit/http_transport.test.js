import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renameSync, writeFileSync } from "node:fs";
import { Writable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import { createHttpResponses, responseEncoding, matchesEtag } from "../../tools/http_responses.mjs";

function response() {
  return {destroyed:false, writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; }};
}
const request = (encoding = "gzip", method = "GET", etag) => ({method,
  headers:{"accept-encoding":encoding, ...(etag && {"if-none-match":etag})}});

test("HTTP negotiation respects quality values and weak entity tags", () => {
  assert.equal(responseEncoding("gzip;q=0, *;q=1", 4096), "identity");
  assert.equal(responseEncoding("gzip; q=0.5, identity;q=1", 4096), "identity");
  assert.equal(responseEncoding("br, gzip;q=0.8, identity;q=0", 1), "gzip");
  assert.equal(responseEncoding("*;q=0", 4096), null);
  assert.equal(responseEncoding("gzip;q=invalid, identity;q=0", 4096), null);
  assert.equal(matchesEtag('"different", W/"same"', '"same"'), true);
});

test("HTTP responses reuse validators, bound concurrent work and preserve original failures", async t => {
  const directory = await mkdtemp(join(tmpdir(), "ngb-http-unit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "asset.js");
  const body = Buffer.from("export const value = 'content';\n".repeat(128));
  await writeFile(path, body);
  let compressions = 0;
  const transport = createHttpResponses({maximumBytes:12000, maximumEntries:2,
    compressBytes:async bytes => { compressions++; return gzipSync(bytes); }});
  const info = await stat(path);
  const results = await Promise.all(Array.from({length:8}, async () => {
    const output = response(); await transport.sendFile(request(), output, path, info, "text/javascript"); return output;
  }));
  assert.equal(compressions, 1, "concurrent cold requests share compression");
  assert.deepEqual(gunzipSync(results[0].body), body);
  const zippedTag = results[0].headers.etag;
  const unchanged = response();
  await transport.sendFile(request("gzip", "GET", "W/" + zippedTag), unchanged, path, info, "text/javascript");
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.body, undefined);
  const raw = response();
  await transport.sendFile(request("gzip;q=0", "HEAD", zippedTag), raw, path, info, "text/javascript");
  assert.equal(raw.status, 200, "compressed validator cannot validate identity bytes");
  assert.equal(raw.body, undefined);
  assert.notEqual(raw.headers.etag, zippedTag);
  await writeFile(path, Buffer.from(body.toString().replaceAll("value", "other")));
  const changed = response();
  await transport.sendFile(request("gzip", "GET", zippedTag), changed, path, await stat(path), "text/javascript");
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.etag, zippedTag);
  for (let index = 0; index < 5; index++) {
    const other = join(directory, "asset" + index + ".js"); await writeFile(other, body);
    await transport.sendFile(request(), response(), other, await stat(other), "text/javascript");
  }
  assert.ok(transport.stats().bytes <= 12000 && transport.stats().entries <= 2);
  const original = Object.assign(new Error("gzip injected failure", {cause:new Error("compressor cause")}), {code:"ZIP_INJECTED"});
  const failing = createHttpResponses({compressBytes:async () => { throw original; }});
  await assert.rejects(failing.sendFile(request(), response(), path, await stat(path), "text/javascript"), error => error === original);
  await assert.rejects(failing.sendJson(request(), response(), {text:body.toString()}), error => error === original);
  const healthy = response();
  await failing.sendFile(request("identity"), healthy, path, await stat(path), "text/javascript");
  assert.deepEqual(healthy.body, await readFile(path), "compression failure does not poison identity");
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const bounded = createHttpResponses({concurrency:1, maximumPending:1, compressBytes:async bytes => { await gate; return gzipSync(bytes); }});
  let serializations = 0;
  const jsonValue = {toJSON() { serializations++; return {text:body.toString()}; }};
  const first = bounded.sendJson(request(), response(), jsonValue);
  const second = bounded.sendJson(request(), response(), jsonValue);
  await assert.rejects(bounded.sendJson(request(), response(), jsonValue), {code:"HTTP_CAPACITY"});
  await assert.rejects(bounded.sendJson(request("identity"), response(), jsonValue), {code:"HTTP_CAPACITY"});
  assert.equal(serializations, 1, "queued/rejected JSON requests allocate no serialized copy, including identity");
  release(); await Promise.all([first, second]);
  assert.equal(serializations, 2);
  const disconnected = response(); disconnected.destroyed = true;
  await bounded.sendJson(request(), disconnected, jsonValue);
  assert.equal(serializations, 2, "disconnected JSON is skipped before serialization");
  const serializationFailure = new Error("original JSON serialization failure");
  await assert.rejects(bounded.sendJson(request(), response(), {toJSON() { throw serializationFailure; }}), error => error === serializationFailure);
  const recovered = response();
  await bounded.sendJson(request("identity"), recovered, {ok:true});
  assert.equal(recovered.status, 200, "serialization exceptions release the preparation slot");
  const forbiddenEncoding = response();
  await bounded.sendJson(request("*;q=0"), forbiddenEncoding, {private:true});
  assert.equal(forbiddenEncoding.status, 406);
  assert.equal(forbiddenEncoding.headers["cache-control"], "no-store", "negotiation failure remains a private response");
  // Opening the stream once pins its inode across replacement. Mutable streams
  // never carry a validator or promised length, including truncation in-place.
  for (const mode of ["replace", "truncate"]) {
    await writeFile(path, body);
    const content = [];
    const output = new Writable({write(chunk, _encoding, done) { content.push(Buffer.from(chunk)); done(); }});
    output.writeHead = (status, headers) => {
      output.status = status; output.headers = headers;
      if (mode === "replace") renameSync(path, path + ".old");
      writeFileSync(path, "changed");
    };
    const streams = createHttpResponses({maximumFileBytes:1});
    await streams.sendFile(request("identity"), output, path, await stat(path), "text/javascript");
    assert.equal(output.status, 200);
    assert.equal(output.headers["cache-control"], "no-store");
    assert.equal(output.headers.etag, undefined);
    assert.equal(output.headers["content-length"], undefined);
    assert.deepEqual(Buffer.concat(content), mode === "replace" ? body : Buffer.from("changed"));
    assert.equal(streams.stats().active, 0);
    assert.equal(streams.stats().streaming.active, 0, "stream slot and file descriptor finish cleanly");
  }
  await writeFile(path, body);
  const isolated = createHttpResponses({maximumFileBytes:1});
  const releases = [];
  let started;
  const bothStarted = new Promise(resolve => { started = resolve; });
  const slowResponse = () => {
    const output = new Writable({write(_chunk, _encoding, done) {
      releases.push(done); if (releases.length === 2) started();
    }});
    output.writeHead = () => {};
    return output;
  };
  const currentInfo = await stat(path);
  const slow = [isolated.sendFile(request("identity"), slowResponse(), path, currentInfo, "text/javascript"),
    isolated.sendFile(request("identity"), slowResponse(), path, currentInfo, "text/javascript")];
  await bothStarted;
  let timeout;
  try {
    await Promise.race([isolated.sendJson(request(), response(), {text:body.toString()}),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Slow streams blocked JSON preparation")), 2000); })]);
  } finally {
    clearTimeout(timeout);
    releases.forEach(done => done()); await Promise.all(slow);
  }
  assert.equal(isolated.stats().streaming.active, 0);
});
