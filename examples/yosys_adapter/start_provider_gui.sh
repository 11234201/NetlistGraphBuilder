#!/bin/sh
# Optional Tcl StartGui-compatible wrapper; credentials remain in the environment.
set -eu
adapterDir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repoRoot=$(CDPATH= cd -- "$adapterDir/../.." && pwd)
nodeBinary=${NGB_NODE_BINARY:-node}
serveScript=${NGB_SERVE_SCRIPT:-"$repoRoot/tools/serve.mjs"}
if [ "${1:-}" = start ]; then
  : "${NGB_PROVIDER_URL:?Set the loopback Yosys provider URL}"
  exec "$nodeBinary" "$serveScript" "$@" --provider "$NGB_PROVIDER_URL"
fi
exec "$nodeBinary" "$serveScript" "$@"
