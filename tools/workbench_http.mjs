import { isIPv6 } from "node:net";

export function httpOrigin(host, port) {
  return `http://${isIPv6(host) ? `[${host}]` : host}:${port}`;
}

// HTTP/1.0 may omit Host. Use the accepting socket, including the OS-assigned
// port. This base is only for URL parsing, never a substitute for authorization.
export function requestUrl(request) {
  const base = request.headers.host
    ? `http://${request.headers.host}`
    : httpOrigin(request.socket.localAddress, request.socket.localPort);
  return new URL(request.url || "/", base);
}
