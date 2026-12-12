#!/bin/sh
# Optional Tcl StartGui-compatible wrapper; credentials remain in the environment.
set -eu
adapterDir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repoRoot=$(CDPATH= cd -- "$adapterDir/../.." && pwd)
nodeBinary=${NGB_NODE_BINARY:-node}
serveScript=${NGB_SERVE_SCRIPT:-"$repoRoot/tools/serve.mjs"}
if [ -n "${NGB_LAUNCHER_BIN:-}" ]; then
  if [ ! -x "$NGB_LAUNCHER_BIN" ]; then
    printf '%s\n' 'The configured NGB launcher is not executable' >&2
    exit 2
  fi
  if [ "${1:-}" = start ]; then
    : "${NGB_PROVIDER_URL:?Set the loopback Yosys provider URL}"
    exec "$NGB_LAUNCHER_BIN" "$@" --provider "$NGB_PROVIDER_URL"
  fi
  exec "$NGB_LAUNCHER_BIN" "$@"
fi
if [ "${1:-}" = start ]; then
  : "${NGB_PROVIDER_URL:?Set the loopback Yosys provider URL}"
  exec "$nodeBinary" "$serveScript" "$@" --provider "$NGB_PROVIDER_URL"
fi
exec "$nodeBinary" "$serveScript" "$@"
