#pragma once
#include "SnapshotCatalog.hpp"

namespace ngb {
// Optional extension is injected at the Provider composition boundary. The
// seven-method core remains usable without compiling this file.
Json DispatchSnapshotExtension(SnapshotCatalog& catalog, const std::string& method,
    const Json& params, const RequestCancelToken& token);
} // namespace ngb
