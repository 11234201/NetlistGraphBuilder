import { request } from "node:http";
import { readSync, closeSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";

export const PROVIDER_PROXY_MAX_BYTES = 32 * 1024 * 1024;
export const PROVIDER_PROXY_TIMEOUT_MS = 15000;
const protocol = "ngb-provider/1.0";
const paths = new Set(["/api/provider/config", "/api/provider/rpc", "/api/provider/events"]);
const loopback = value => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(value);

export class ProviderProxyError extends Error {
  constructor(code, message, status = 502, cause) {
    super(message, cause === undefined ? undefined : {cause});
    this.name = "ProviderProxyError"; this.code = code; this.status = status;
  }
}
const failure = (code, message, status, cause) => new ProviderProxyError(code, message, status, cause);

export function parseProviderEndpoint(value) {
  const match = typeof value === "string" && /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})$/.exec(value);
  if (!match || Number(match[2]) > 65535)
    throw failure("provider.invalid-endpoint", "--provider requires an explicit loopback HTTP address and port", 400);
  return Object.freeze({hostname:match[1] === "[::1]" ? "::1" : match[1],port:Number(match[2])});
}

export function readProviderToken({env = process.env, tokenFd} = {}) {
  let secret;
  if (tokenFd !== undefined && tokenFd !== null) {
    if (!/^(?:0|[1-9][0-9]{0,9})$/.test(String(tokenFd)) || Number(tokenFd) > 2147483647)
      throw failure("provider.invalid-token-fd", "--provider-token-fd requires a valid file descriptor", 400);
    const fd = Number(tokenFd), parts = [];
    let size = 0;
    try {
      while (size <= 4096) {
        const buffer = Buffer.alloc(Math.min(1024, 4097 - size));
        const count = readSync(fd, buffer, 0, buffer.length, null);
        if (!count) break;
        const part = buffer.subarray(0,count); parts.push(part); size += count;
        if (part.includes(10)) break;
      }
      secret = Buffer.concat(parts).toString("utf8").replace(/\r?\n$/, "");
    } catch (cause) { throw failure("provider.invalid-token-fd", "Could not read the provider token descriptor", 400, cause); }
    finally { try { closeSync(fd); } catch { /* The owning read error takes priority. */ } }
  } else secret = env.NGB_PROVIDER_TOKEN;
  // Never pass provider credentials to browser helpers or launcher child processes.
  delete env.NGB_PROVIDER_TOKEN;
  if (typeof secret !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(secret))
    throw failure("provider.invalid-token", "A bounded provider token is required through environment or descriptor", 400);
  return secret;
}

function authorize(req, token) {
  let host;
  try { host = new URL("http://" + req.headers.host); }
  catch { throw failure("provider.forbidden", "Provider access requires a loopback host", 403); }
  if (!loopback(req.socket.remoteAddress) || !["127.0.0.1", "[::1]"].includes(host.hostname) ||
      req.headers.origin && req.headers.origin !== host.origin)
    throw failure("provider.forbidden", "Provider access requires a loopback same-origin request", 403);
  const expected = Buffer.from("Bearer " + token), supplied = Buffer.from(req.headers.authorization || "");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied,expected))
    throw failure("provider.unauthorized", "Provider access requires a paired session", 401);
}

function readBody(req, maxBytes, timeoutMs) {
  return new Promise((resolve,reject) => {
    const parts = []; let size = 0, settled = false;
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.removeListener("data",data); req.removeListener("end",end);
      if (error) { req.resume(); reject(error); }
      else resolve(Buffer.concat(parts,size));
    }
    function data(part) { size += part.length; if (size > maxBytes) finish(failure("provider.request-limit", "Provider request exceeds its byte budget", 413)); else parts.push(part); }
    function end() { finish(); }
    const timer=setTimeout(()=>finish(failure("provider.timeout","Provider request timed out",504)),timeoutMs);
    req.on("data",data); req.once("end",end); req.once("error",finish);
    req.once("aborted",()=>finish(failure("CANCELLED","Provider request cancelled",499)));
    if (Number(req.headers["content-length"]) > maxBytes) finish(failure("provider.request-limit", "Provider request exceeds its byte budget",413));
  });
}

export function createProviderProxy({providerUrl, providerToken, browserToken, log,
  maxBytes = PROVIDER_PROXY_MAX_BYTES, timeoutMs = PROVIDER_PROXY_TIMEOUT_MS} = {}) {
  const endpoint = providerUrl ? parseProviderEndpoint(providerUrl) : null;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > PROVIDER_PROXY_MAX_BYTES ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > PROVIDER_PROXY_TIMEOUT_MS)
    throw failure("provider.invalid-policy", "Invalid provider proxy resource budget",400);
  if (endpoint && (typeof providerToken !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(providerToken)))
    throw failure("provider.invalid-token", "Provider token is unavailable",400);
  const requests = new Set();
  const clients = new Set();
  let closed = false, active = 0;
  function report(error) {
    try { log?.error("provider.request_failed", error, {operation:"provider.request",code:error.code || "provider.unreachable"}); }
    catch { /* Log failures cannot mask the original transport failure. */ }
  }
  function json(res,status,body) {
    if (res.destroyed) return;
    const text=JSON.stringify(body);
    res.writeHead(status,{"content-type":"application/json; charset=utf-8","cache-control":"no-store","connection":"close","content-length":Buffer.byteLength(text)});
    res.end(text);
  }
  async function route(req,res) {
    const path = (req.url || "").split("?",1)[0];
    if (!paths.has(path)) return false;
    let upstream, cancelled = false, timer, counted = false, client;
    const abort = () => { cancelled = true; upstream?.destroy(failure("CANCELLED","Provider request cancelled",499)); };
    req.once("aborted",abort);
    res.once("close",()=>{ if (!res.writableFinished) abort(); });
    try {
      authorize(req,browserToken);
      if (req.url !== path) throw failure("provider.invalid-request","Provider proxy does not accept query parameters",400);
      const method = path === "/api/provider/rpc" ? "POST" : "GET";
      if (req.method !== method) throw failure("provider.invalid-request","Invalid provider proxy method",405);
      if (path === "/api/provider/config") { json(res,200,{enabled:Boolean(endpoint),protocol}); return true; }
      if (!endpoint || closed) throw failure("provider.unreachable","Provider integration is unavailable",502);
      if (active >= 8) throw failure("provider.busy","Provider proxy capacity reached",503);
      active++; counted = true;
      client={req,res,abort};clients.add(client);
      const stream = path.endsWith("/events");
      const lastId = req.headers["last-event-id"];
      if (stream && lastId !== undefined && (!/^[0-9]{1,16}$/.test(lastId) || !Number.isSafeInteger(Number(lastId))))
        throw failure("provider.invalid-request","Invalid provider event cursor",400);
      if (stream && (req.headers["transfer-encoding"] || Number(req.headers["content-length"] || 0) !== 0))
        throw failure("provider.invalid-request","Provider events do not accept request bodies",400);
      if (!stream && req.headers["content-type"]?.split(";")[0] !== "application/json")
        throw failure("provider.invalid-request","Provider RPC requires JSON content type",415);
      const body = stream ? undefined : await readBody(req,maxBytes,timeoutMs);
      if (cancelled) return true;
      await new Promise((resolve,reject) => {
        let settled = false;
        function settle(error) { if (settled) return; settled=true; error ? reject(error) : resolve(); }
        upstream=request({...endpoint,path:stream?"/events":"/rpc",method,agent:false,headers:{
          authorization:"Bearer " + providerToken,"accept-encoding":"identity",
          ...(stream && lastId !== undefined && {"last-event-id":lastId}),
          accept:stream?"text/event-stream":"application/json",...(body && {"content-type":"application/json","content-length":body.length})
        }},response=>{
          if (response.statusCode !== 200 || response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity") {
            settle(failure("provider.unreachable","Provider returned an unsuccessful response",502)); response.destroy(); return;
          }
          if (Number(response.headers["content-length"]) > maxBytes) {
            settle(failure("provider.response-limit","Provider response exceeds its byte budget",413)); response.destroy(); return;
          }
          let size=0; const parts=[];
          if (stream) {
            res.useChunkedEncodingByDefault=false;
            res.writeHead(200,{"content-type":"text/event-stream; charset=utf-8","cache-control":"no-store","connection":"close"});
            res.flushHeaders();
          }
          response.on("data",part=>{
            size+=part.length;
            if (size > maxBytes) { settle(failure("provider.response-limit","Provider response exceeds its byte budget",413)); response.destroy(); return; }
            if (stream) { if (!res.write(part)) { response.pause();res.once("drain",()=>response.resume()); } }
            else parts.push(part);
          });
          response.once("error",error=>settle(error));
          response.once("aborted",()=>settle(failure("provider.unreachable","Provider response was interrupted",502)));
          response.once("end",()=>{
            if (stream) res.end();
            else if (!settled) {
              const output=Buffer.concat(parts,size);
              res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store","connection":"close","content-length":output.length});
              res.end(output);
            }
            settle();
          });
        });
        requests.add(upstream);
        upstream.once("error",error=>settle(error));
        upstream.setTimeout(timeoutMs,()=>upstream.destroy(failure("provider.timeout","Provider request timed out",504)));
        if (!stream) timer=setTimeout(()=>upstream.destroy(failure("provider.timeout","Provider request timed out",504)),timeoutMs);
        upstream.end(body);
      });
    } catch (cause) {
      if (!cancelled && cause?.code !== "CANCELLED") {
        const error = cause instanceof ProviderProxyError ? cause : failure("provider.unreachable","Could not reach the provider",502,cause);
        report(error);
        if (!res.headersSent) json(res,error.status,{error:{code:error.code,message:error.message}});
        else res.destroy();
      } else if (!res.destroyed) res.destroy();
    } finally {
      clearTimeout(timer); if (upstream) { requests.delete(upstream);upstream.destroy(); }
      if (client) clients.delete(client);
      if (counted) active--;
    }
    return true;
  }
  return {route,close(){closed=true;
    for(const client of clients){client.abort();client.req.destroy();client.res.destroy();}clients.clear();
    for(const req of requests)req.destroy(failure("CANCELLED","Provider proxy closed",499));requests.clear();}};
}
