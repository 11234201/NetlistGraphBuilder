#include "Provider.hpp"
#include "SubgraphTracer.hpp"
#include <algorithm>
#include <deque>
#include <set>
#include <sstream>

namespace ngb {
namespace {
[[noreturn]] void Invalid() { throw std::invalid_argument("Invalid provider request parameters"); }
void Fields(const Json& value, std::initializer_list<const char*> required, std::initializer_list<const char*> optional = {}) {
    if (!value.IsObject()) Invalid();
    std::set<std::string> keys;
    for (const auto* key : required) { keys.insert(key); if (!value.Contains(key)) Invalid(); }
    for (const auto* key : optional) keys.insert(key);
    for (const auto& entry : value.AsObject()) if (!keys.count(entry.first)) Invalid();
}
void Text(const Json& value, std::size_t maximum = 65536) {
    if (!value.IsString() || value.AsString().empty() || Json::TextLength(value.AsString()) > maximum) Invalid();
}
void Integer(const Json& value, std::int64_t minimum, std::int64_t maximum = Json::MaxInteger) {
    if (!value.IsInt() || value.AsInt() < minimum || value.AsInt() > maximum) Invalid();
}
void Boolean(const Json& value) { if (!value.IsBool()) Invalid(); }
void Path(const Json& value) {
    if (!value.IsArray() || value.AsArray().size() > 64) Invalid();
    for (const auto& part : value.AsArray()) Text(part);
}
void RequestId(const Json& value) {
    if (value.IsString()) Text(value, 256); else Integer(value, 1);
}
std::string Key(const Json& id) { RequestId(id); return (id.IsString() ? "s:" : "n:") + (id.IsString() ? id.AsString() : std::to_string(id.AsInt())); }
void Ref(const Json& value) {
    Fields(value, {"canonicalId", "displayName", "escaped", "kind", "moduleName", "occurrencePath", "signalSpan"}, {"terminalId"});
    for (const auto* key : {"canonicalId", "displayName", "moduleName"}) Text(value.At(key));
    Boolean(value.At("escaped")); Path(value.At("occurrencePath")); Text(value.At("kind"));
    const std::set<std::string> kinds{"module", "cell", "port", "net", "pin"};
    if (!kinds.count(value.At("kind").AsString())) Invalid();
    if (value.Contains("terminalId")) Text(value.At("terminalId"));
    const auto& span = value.At("signalSpan");
    if (!span.IsNull()) {
        Fields(span, {"signalId", "left", "right"}); Text(span.At("signalId"));
        Integer(span.At("left"), -Json::MaxInteger); Integer(span.At("right"), -Json::MaxInteger);
        const long double width = std::abs(static_cast<long double>(span.At("left").AsInt()) - span.At("right").AsInt()) + 1;
        if (width > 65536) Invalid();
    }
}
void Refs(const Json& value) {
    if (!value.IsArray() || value.AsArray().empty() || value.AsArray().size() > 64) Invalid();
    for (const auto& ref : value.AsArray()) Ref(ref);
}
void CommonModule(const Json& params) {
    Text(params.At("designId")); Integer(params.At("revision"), 1); Text(params.At("moduleName")); Path(params.At("occurrencePath"));
    if (params.Contains("rootModuleName")) Text(params.At("rootModuleName"));
}
std::string Resolve(const Snapshot& snapshot, const std::string& root, const Json& occurrence, std::vector<std::string>* chain = nullptr) {
    auto current = snapshot.m_modules.find(root);
    if (current == snapshot.m_modules.end()) throw ProviderError("OBJECT_NOT_FOUND", "Unknown hierarchy root", "ResolveOccurrence");
    if (chain) chain->push_back(root);
    for (const auto& part : occurrence.AsArray()) {
        const auto& cells = current->second.At("cells").AsArray();
        const auto cell = std::find_if(cells.begin(), cells.end(), [&](const Json& value) { return value.At("canonicalId") == part; });
        if (cell == cells.end() || !cell->At("isHinst").AsBool() || cell->At("moduleName").IsNull())
            throw ProviderError("OBJECT_NOT_FOUND", "Unknown hierarchical occurrence", "ResolveOccurrence");
        current = snapshot.m_modules.find(cell->At("moduleName").AsString());
        if (current == snapshot.m_modules.end()) throw ProviderError("OBJECT_NOT_FOUND", "Occurrence module is unavailable", "ResolveOccurrence");
        if (chain) chain->push_back(current->first);
    }
    return current->first;
}
Json Hierarchy(const Snapshot& snapshot, const Json& params, const RequestCancelToken& token) {
    const auto root = params.Contains("rootModuleName") ? params.At("rootModuleName").AsString() : snapshot.m_topModules.front();
    std::vector<std::string> ancestors;
    const auto moduleName = Resolve(snapshot, root, params.At("parentOccurrencePath"), &ancestors);
    struct Pending { std::string m_module; Json::Array m_path; std::vector<std::string> m_chain; std::int64_t m_level; };
    std::deque<Pending> queue;
    queue.push_back(Pending{moduleName, params.At("parentOccurrencePath").AsArray(), ancestors, 0});
    Json::Array nodes;
    bool budget = false;
    std::size_t work = 0;
    while (!queue.empty() && !budget) {
        auto item = std::move(queue.front()); queue.pop_front();
        // Extraction uses stable canonical ordering, but sort here for other hosts.
        std::vector<const Json*> cells;
        for (const auto& cell : snapshot.m_modules.at(item.m_module).At("cells").AsArray()) cells.push_back(&cell);
        std::sort(cells.begin(), cells.end(), [](const Json* left, const Json* right) { return left->At("canonicalId").AsString() < right->At("canonicalId").AsString(); });
        for (const auto* cell : cells) {
            if ((++work & 63) == 0) CheckCancelled(token);
            if (work > 1000000 || nodes.size() >= 100000) { budget = true; break; }
            if (!cell->At("isHinst").AsBool() || cell->At("moduleName").IsNull()) continue;
            if (item.m_path.size() >= 64) { budget = true; break; }
            const auto target = snapshot.m_modules.find(cell->At("moduleName").AsString()); if (target == snapshot.m_modules.end()) continue;
            std::size_t children = 0, leaves = 0;
            for (const auto& nested : target->second.At("cells").AsArray()) {
                if ((++work & 63) == 0) CheckCancelled(token);
                if (work > 1000000) { budget = true; break; }
                if (nested.At("isHinst").AsBool()) ++children; else ++leaves;
            }
            if (budget) break;
            auto path = item.m_path; path.push_back(cell->At("canonicalId"));
            const bool cycle = std::find(item.m_chain.begin(), item.m_chain.end(), target->first) != item.m_chain.end();
            nodes.emplace_back(Json::Object{{"canonicalId", cell->At("canonicalId")}, {"displayName", cell->At("displayName")}, {"escaped", cell->At("escaped")},
                {"moduleName", target->first}, {"canonicalPath", path}, {"childCount", std::uint64_t(children)}, {"leafCount", std::uint64_t(leaves)},
                {"isCycle", cycle}, {"parameterBinding", cell->At("parameterBinding")}});
            if (item.m_level + 1 < params.At("depth").AsInt() && !cycle && path.size() < 64) {
                auto chain = item.m_chain; chain.push_back(target->first);
                queue.push_back(Pending{target->first, std::move(path), std::move(chain), item.m_level + 1});
            }
        }
    }
    std::size_t offset = 0;
    // Bind cursors to immutable revision, root, parent and depth. Tokens are
    // opaque exact JSON envelopes; altered scope or stale revision is rejected.
    const auto cursorScope = Json(Json::Array{snapshot.m_revision, root, params.At("parentOccurrencePath"), params.At("depth")}).Dump();
    if (!params.At("cursor").IsNull()) {
        if (!params.At("cursor").IsString() || params.At("cursor").AsString().size() > 4096) Invalid();
        const auto cursor = Json::Parse(params.At("cursor").AsString());
        Fields(cursor, {"scope", "offset"}); Text(cursor.At("scope"), 4096); Integer(cursor.At("offset"), 0);
        if (cursor.At("scope").AsString() != cursorScope) Invalid();
        offset = std::size_t(cursor.At("offset").AsInt());
    }
    if (offset > nodes.size()) Invalid();
    const auto end = std::min(nodes.size(), offset + std::size_t(params.At("limit").AsInt()));
    Json next = nullptr;
    if (end < nodes.size()) {
        try {
            const auto encoded = Json(Json::Object{{"scope", cursorScope}, {"offset", std::uint64_t(end)}}).Dump();
            if (Json::TextLength(encoded) <= 4096) next = encoded; else budget = true;
        } catch (const std::invalid_argument&) { budget = true; }
    }
    Json::Array page; page.reserve(end - offset);
    for (auto index = offset; index < end; ++index) page.push_back(CopyJsonChecked(nodes[index], token));
    Json::Object result;
    result.emplace("designId", snapshot.m_designId); result.emplace("sourceRevision", snapshot.m_revision);
    result.emplace("nodes", std::move(page)); result.emplace("truncated", budget || end < nodes.size()); result.emplace("nextCursor", std::move(next));
    if (params.Contains("rootModuleName")) result["rootModuleName"] = root;
    return result;
}
Json ErrorResponse(const Json& id, int code, const char* message, const std::string& symbol = {}) {
    Json::Object error{{"code", code}, {"message", message}};
    if (!symbol.empty()) {
        Json::Object data{{"code", symbol}};
        if (symbol == "PROVIDER_BUSY") data["retryAfterMs"] = 25;
        error["data"] = std::move(data);
    }
    return Json::Object{{"jsonrpc", "2.0"}, {"id", id}, {"error", error}};
}
int ErrorCode(const std::string& symbol) {
    // Trivially destructible: a plugin's global runtime may still be joining
    // request workers during process teardown, after function-local statics.
    static constexpr std::pair<const char*, int> codes[]{{"PROVIDER_UNREACHABLE", -32001}, {"PROVIDER_TIMEOUT", -32002}, {"PROVIDER_BUSY", -32003}, {"PROVIDER_UNAUTHORIZED", -32004},
        {"STALE_REVISION", -32005}, {"OBJECT_NOT_FOUND", -32006}, {"BUDGET_EXCEEDED", -32007}, {"CANCELLED", -32008}};
    for (const auto& code : codes) if (symbol == code.first) return code.second;
    return -32603;
}
} // namespace

void ValidateModuleScope(const Snapshot& snapshot, const Json& params) {
    const auto name = params.At("moduleName").AsString();
    if (!snapshot.m_modules.count(name)) throw ProviderError("OBJECT_NOT_FOUND", "Module is unavailable", "ValidateModuleScope");
    if (!params.At("occurrencePath").AsArray().empty() || params.Contains("rootModuleName")) {
        const auto root = params.Contains("rootModuleName") ? params.At("rootModuleName").AsString() : snapshot.m_topModules.front();
        if (Resolve(snapshot, root, params.At("occurrencePath")) != name)
            throw ProviderError("OBJECT_NOT_FOUND", "Module does not match the requested occurrence", "ValidateModuleScope");
    }
}
Json ScopedModule(const Snapshot& snapshot, const Json& params, const RequestCancelToken& token) {
    CheckCancelled(token);
    ValidateModuleScope(snapshot, params);
    auto module = CopyJsonChecked(snapshot.m_modules.at(params.At("moduleName").AsString()), token);
    module["occurrencePath"] = CopyJsonChecked(params.At("occurrencePath"), token);
    if (params.Contains("rootModuleName")) module["rootModuleName"] = params.At("rootModuleName");
    return module;
}

void Provider::CancelAll() {
    std::lock_guard<std::mutex> lock(requestMutex_);
    stopping_ = true;
    for (const auto& entry : requests_) entry.second->store(true, std::memory_order_relaxed);
}
Json Provider::Handle(const Json& request) {
    return HandleRequest(request, nullptr);
}
std::string Provider::HandleEncoded(const Json& request) {
    std::string encoded;
    auto response = HandleRequest(request, &encoded);
    // Error/early control responses are small owned envelopes. Successful read
    // encoding happens inside HandleRequest while cancellation is registered.
    return encoded.empty() ? response.Dump() : std::move(encoded);
}
Json Provider::HandleRequest(const Json& request, std::string* encoded) {
    Json id = nullptr;
    Json context = Json::Object{};
    std::string method;
    RequestCancelToken token;
    std::vector<std::string> registered;
    bool encoding = false;
    const auto cleanup = [&] {
        std::lock_guard<std::mutex> lock(requestMutex_);
        for (const auto& key : registered) { auto found = requests_.find(key); if (found != requests_.end() && found->second == token) requests_.erase(found); }
    };
    try {
        // Invalid envelope errors differ from invalid method parameter errors.
        try {
            Fields(request, {"jsonrpc", "id", "method", "params"});
            RequestId(request.At("id")); id = request.At("id");
            if (!request.At("jsonrpc").IsString() || request.At("jsonrpc").AsString() != "2.0") Invalid();
            Text(request.At("method"), 256); if (!request.At("params").IsObject()) Invalid();
            method = request.At("method").AsString();
        } catch (const std::exception&) { return ErrorResponse(id, -32600, "Invalid JSON-RPC request"); }
        const std::set<std::string> known{"provider.getCapabilities", "design.getInfo", "design.getHierarchy", "design.getModuleGraph", "design.traceSubgraph", "timing.getOverlay", "design.cancelRequest", "events.subscribe"};
        const bool snapshotMethod = method == "design.listRevisions" || method == "design.getRevisionMapping";
        if (!known.count(method) && !(snapshotMethod && extension_)) return ErrorResponse(id, -32601, "Unknown provider method");
        const auto& params = request.At("params");
        // Keep only requested safe integer revisions. Current catalogue state
        // must never be attached to a failed historical or superseded request.
        const auto captureRevision = [&](const Json& value, const char* inputKey, const char* outputKey) {
            if (value.IsObject() && value.Contains(inputKey) && value.At(inputKey).IsInt() && value.At(inputKey).AsInt() >= 1)
                context[outputKey] = value.At(inputKey);
        };
        captureRevision(params, "revision", "documentRevision");
        if (method == "design.getRevisionMapping") {
            if (params.Contains("from")) captureRevision(params.At("from"), "sourceRevision", "fromRevision");
            if (params.Contains("to")) captureRevision(params.At("to"), "sourceRevision", "toRevision");
        }
        if (method == "design.cancelRequest") {
            Fields(params, {"requestId"}); const auto key = Key(params.At("requestId"));
            std::lock_guard<std::mutex> lock(requestMutex_);
            const auto found = requests_.find(key); const bool cancelled = found != requests_.end();
            if (cancelled) found->second->store(true, std::memory_order_relaxed);
            return Json::Object{{"jsonrpc", "2.0"}, {"id", id}, {"result", Json::Object{{"cancelled", cancelled}}}};
        }
        // Register before any snapshot lookup, graph copy or traversal. Trace
        // identity aliases are type-sensitive and cannot overwrite active work.
        std::set<std::string> keys{Key(id)};
        if (method == "design.traceSubgraph" && params.Contains("requestId")) keys.insert(Key(params.At("requestId")));
        token = std::make_shared<std::atomic<bool>>(false);
        // Allocate cleanup bookkeeping before mutating the active registry.
        registered.assign(keys.begin(), keys.end());
        {
            std::lock_guard<std::mutex> lock(requestMutex_);
            if (stopping_) throw ProviderError("CANCELLED", "Provider is stopping", "Provider::Handle");
            if (requests_.size() + keys.size() > 64) throw ProviderError("PROVIDER_BUSY", "Read-only request capacity reached", "Provider::Handle");
            for (const auto& key : keys) if (requests_.count(key)) throw ProviderError("PROVIDER_BUSY", "Request identity is already active", "Provider::Handle");
            for (const auto& key : keys) requests_.emplace(key, token);
        }
        ModuleProjection projection;
        auto result = Dispatch(method, params, token, encoded ? &projection : nullptr); CheckCancelled(token);
        // std::map's initializer_list copies const elements, even when a value
        // was spelled std::move. Emplace the large result to avoid an implicit
        // uncancellable full DTO copy at the RPC envelope boundary.
        Json::Object response;
        response.emplace("jsonrpc", "2.0"); response.emplace("id", id); response.emplace("result", std::move(result));
        if (encoded) {
            encoding = true;
            const auto checkpoint = [&] { CheckCancelled(token); };
            const Json envelope(std::move(response));
            *encoded = projection.m_module
                ? Json::DumpWithObjectFieldProjection(envelope, "result", *projection.m_module, projection.m_scopeOverrides, checkpoint)
                : envelope.Dump(checkpoint);
            encoding = false;
        }
        cleanup();
        // cleanup shares the cancellation mutex. A cancel accepted before its
        // erase must win; a later cancel correctly reports no active request.
        CheckCancelled(token);
        if (encoded) return nullptr;
        return response;
    } catch (const ProviderError& error) {
        if (encoded) encoded->clear();
        const auto original = std::current_exception(); cleanup();
        const int code = ErrorCode(error.m_code);
        const auto symbol = code == -32603 ? std::string() : error.m_code;
        if (symbol != "CANCELLED") Diagnostic(method, id, context, symbol.empty() ? "provider.internal-failed" : symbol, error.what(), original, symbol == "PROVIDER_BUSY" || symbol == "STALE_REVISION" || symbol == "BUDGET_EXCEEDED");
        // Only fixed implementation messages are ProviderError messages.
        return ErrorResponse(id, code, code == -32603 ? "Provider request failed" : error.what(), symbol);
    } catch (const std::invalid_argument&) {
        if (encoded) encoded->clear();
        const auto original = std::current_exception(); cleanup();
        if (encoding) {
            // Preserve the actual encoder exception at the request owner, with
            // its original ID/scope. Do not wrap it as a new ProviderError.
            Diagnostic(method, id, context, "provider.response-budget", "Response cannot be encoded within transport bounds", original, true);
            return ErrorResponse(id, -32007, "Response cannot be encoded within transport bounds", "BUDGET_EXCEEDED");
        }
        Diagnostic(method, id, context, "provider.invalid-params", "Invalid provider request parameters", original, true);
        return ErrorResponse(id, -32602, "Invalid provider request parameters");
    } catch (...) {
        if (encoded) encoded->clear();
        const auto original = std::current_exception(); cleanup();
        Diagnostic(method, id, context, "provider.internal-failed", "Provider request failed", original, false);
        return ErrorResponse(id, -32603, "Provider request failed");
    }
}
void Provider::Diagnostic(const std::string& method, const Json& id, const Json& context, const std::string& code, const char* message, std::exception_ptr error, bool warning) noexcept {
    try {
        DiagnosticSink sink;
        { std::lock_guard<std::mutex> lock(requestMutex_); sink = diagnosticSink_; }
        if (!sink) return;
        // Original exception_ptr stays in-process; public record is bounded and
        // excludes params, response bodies, SDK what() and credentials.
        Json details = Json::Object{{"operation", "provider.request"}, {"code", code}, {"requestId", id}, {"method", method}, {"preservedSnapshot", true},
            {"error", Json::Object{{"name", "ProviderError"}, {"message", message}, {"code", code}}}};
        for (const auto& entry : context.AsObject()) details[entry.first] = entry.second;
        sink(Json::Object{{"timestamp", UtcNow()}, {"level", warning ? "warning" : "error"}, {"phase", "provider"}, {"message", message}, {"details", details}}, error);
    } catch (...) { /* A diagnostic sink cannot mask the owned failure. */ }
}
Json Provider::Dispatch(const std::string& method, const Json& params, const RequestCancelToken& token, ModuleProjection* projection) {
    CheckCancelled(token);
    if (method == "provider.getCapabilities") {
        Fields(params, {});
        Json::Array capabilities{"hierarchy", "moduleGraph", "traceCone", "tracePath", "revisionEvents"};
        if (extension_) { capabilities.emplace_back("revisionSnapshots"); capabilities.emplace_back("cellMapping"); }
        return Json::Object{{"protocol", "ngb-provider/1.0"}, {"protocolVersion", "1.0"}, {"providerName", "Yosys C++ in-process reference"},
            {"capabilities", std::move(capabilities)}, {"readOnly", true},
            {"limits", Json::Object{{"maxNodes", 50000}, {"maxDepth", 64}, {"maxResponseBytes", std::uint64_t(Json::MaxBytes)}}}};
    }
    if (extension_ && (method == "design.listRevisions" || method == "design.getRevisionMapping")) return extension_(method, params, token);
    if (method == "design.getInfo") { Fields(params, {}); return SnapshotInfo(*catalog_.Acquire(), token); }
    if (method == "events.subscribe") {
        Fields(params, {"designId", "sinceRevision"}); Text(params.At("designId")); Integer(params.At("sinceRevision"), 0);
        auto snapshot = catalog_.Acquire();
        if (params.At("designId").AsString() != snapshot->m_designId) throw ProviderError("OBJECT_NOT_FOUND", "Unknown design identity", "Provider::Dispatch");
        return Json::Object{{"subscribed", true}, {"designId", snapshot->m_designId}, {"sourceRevision", snapshot->m_revision}};
    }
    if (method == "design.getHierarchy") {
        Fields(params, {"designId", "revision", "parentOccurrencePath", "depth", "limit", "cursor"}, {"rootModuleName"});
        Text(params.At("designId")); Integer(params.At("revision"), 1); Path(params.At("parentOccurrencePath")); Integer(params.At("depth"), 1, 64); Integer(params.At("limit"), 1, 100000);
        if (params.Contains("rootModuleName")) Text(params.At("rootModuleName"));
    } else if (method == "design.getModuleGraph") {
        Fields(params, {"designId", "revision", "moduleName", "occurrencePath", "includeLeafCells"}, {"rootModuleName"}); CommonModule(params); Boolean(params.At("includeLeafCells"));
    } else if (method == "timing.getOverlay") {
        Fields(params, {"designId", "revision", "moduleName", "occurrencePath", "scope", "corner", "mode"}, {"rootModuleName"}); CommonModule(params);
        Text(params.At("scope")); Text(params.At("corner")); Text(params.At("mode"));
        if (params.At("scope").AsString() != "module" && params.At("scope").AsString() != "occurrence") Invalid();
    } else if (method == "design.traceSubgraph") {
        if (!params.Contains("queryKind") || !params.At("queryKind").IsString()) Invalid();
        const auto kind = params.At("queryKind").AsString();
        if (kind == "cone") {
            Fields(params, {"designId", "revision", "moduleName", "occurrencePath", "queryKind", "crossHierarchy", "maxNodes", "requestId", "roots", "faninDepth", "fanoutDepth"}, {"rootModuleName"});
            Refs(params.At("roots")); Integer(params.At("faninDepth"), 0, 64); Integer(params.At("fanoutDepth"), 0, 64);
        } else if (kind == "path") {
            Fields(params, {"designId", "revision", "moduleName", "occurrencePath", "queryKind", "crossHierarchy", "maxNodes", "requestId", "starts", "ends"}, {"rootModuleName", "through"});
            Refs(params.At("starts")); Refs(params.At("ends"));
            if (params.Contains("through") && (!params.At("through").IsArray() || !params.At("through").AsArray().empty())) Invalid();
        } else Invalid();
        CommonModule(params); Boolean(params.At("crossHierarchy")); Integer(params.At("maxNodes"), 1, 50000); RequestId(params.At("requestId"));
    }
    const auto snapshot = catalog_.Acquire(std::uint64_t(params.At("revision").AsInt()));
    if (params.At("designId").AsString() != snapshot->m_designId) throw ProviderError("OBJECT_NOT_FOUND", "Unknown design identity", "Provider::Dispatch");
    if (method == "design.getHierarchy") return Hierarchy(*snapshot, params, token);
    if (projection && method == "design.getModuleGraph" && params.At("includeLeafCells").AsBool()) {
        ValidateModuleScope(*snapshot, params); CheckCancelled(token);
        // Pin the exact immutable revision through the full encoding. Only
        // scope fields change; the source DTO and its nested values stay const.
        projection->m_snapshot = snapshot;
        projection->m_module = &snapshot->m_modules.at(params.At("moduleName").AsString());
        projection->m_scopeOverrides.emplace("occurrencePath", CopyJsonChecked(params.At("occurrencePath"), token));
        if (params.Contains("rootModuleName")) projection->m_scopeOverrides.emplace("rootModuleName", params.At("rootModuleName"));
        return nullptr;
    }
    auto module = ScopedModule(*snapshot, params, token); CheckCancelled(token);
    if (method == "design.getModuleGraph") {
        if (!params.At("includeLeafCells").AsBool()) {
            std::set<std::string> keep;
            Json::Array cells, connections;
            for (const auto& cell : module.At("cells").AsArray()) { CheckCancelled(token); if (cell.At("isHinst").AsBool()) { keep.insert(cell.At("canonicalId").AsString()); cells.push_back(CopyJsonChecked(cell, token)); } }
            for (const auto& connection : module.At("connections").AsArray()) { CheckCancelled(token); if (keep.count(connection.At("cellId").AsString())) connections.push_back(CopyJsonChecked(connection, token)); }
            module["cells"] = std::move(cells); module["connections"] = std::move(connections);
        }
        return module;
    }
    if (method == "design.traceSubgraph") return SubgraphTracer::Trace(std::move(module), params, token);
    Json::Object result{{"designId", snapshot->m_designId}, {"sourceRevision", snapshot->m_revision}, {"moduleName", params.At("moduleName")}, {"occurrencePath", params.At("occurrencePath")},
        {"staRunId", "yosys-no-sta-rev-" + std::to_string(snapshot->m_revision)}, {"corner", params.At("corner")}, {"mode", params.At("mode")}, {"unit", "ns"}, {"records", Json::Array{}}, {"paths", Json::Array{}}};
    if (params.Contains("rootModuleName")) result["rootModuleName"] = params.At("rootModuleName");
    return result;
}
} // namespace ngb
