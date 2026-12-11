#pragma once
#include "SnapshotModel.hpp"

namespace ngb {
class SubgraphTracer {
public:
    static Json Trace(Json module, const Json& params, const RequestCancelToken& token);
};
} // namespace ngb
