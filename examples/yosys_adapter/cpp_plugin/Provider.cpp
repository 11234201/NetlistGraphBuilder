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
// Only hierarchy reads use these helpers. The module-graph projection keeps its
// existing hot path and the snapshot/request own every borrowed pointer below.
struct HierarchyLimit {};
[[noreturn]] void HierarchyBudgetExceeded() {
    throw ProviderError("BUDGET_EXCEEDED", "Hierarchy response exceeds the read budget", "Hierarchy");
}
struct HierarchyPath {
    const Json* m_component;
    const Json* m_module;
    std::shared_ptr<const HierarchyPath> m_parent;
    std::size_t m_size;
};
struct HierarchyDefinition {
    const std::string* m_name;
    const Json* m_module;
    std::vector<const Json*> m_cells;
    std::size_t m_children = 0, m_leaves = 0;
    bool m_sorted = false, m_hasAvailableChildren = false;
};
struct HierarchyRow {
    const Json* m_cell = nullptr;
    const HierarchyDefinition* m_target = nullptr;
    std::shared_ptr<const HierarchyPath> m_path;
    bool m_cycle = false;
};
class HierarchyWalk {
public:
    HierarchyWalk(const Snapshot& snapshot, const std::string& root, const Json& parent, std::int64_t depth,
        const RequestCancelToken& token) : snapshot_(snapshot), token_(token), depth_(depth) {
        auto* definition = &Definition(root);
        auto path = std::make_shared<const HierarchyPath>(HierarchyPath{nullptr, definition->m_module, {}, 0});
        for (const auto& part : parent.AsArray()) {
            Sort(*definition);
            const auto found = std::lower_bound(definition->m_cells.begin(), definition->m_cells.end(), part.AsString(),
                [](const Json* cell, const std::string& id) { return cell->At("canonicalId").AsString() < id; });
            if (found == definition->m_cells.end() || (*found)->At("canonicalId") != part)
                throw ProviderError("OBJECT_NOT_FOUND", "Unknown hierarchical occurrence", "ResolveOccurrence");
            definition = &Definition((*found)->At("moduleName").AsString());
            path = std::make_shared<const HierarchyPath>(HierarchyPath{&part, definition->m_module, path, path->m_size + 1});
        }
        queue_.push_back(Pending{definition, std::move(path), 0, 0});
    }
    bool Next(HierarchyRow& row) {
        while (!queue_.empty()) {
            auto& current = queue_.front();
            Sort(*current.m_definition);
            if (current.m_index == current.m_definition->m_cells.size()) { queue_.pop_front(); continue; }
            Spend();
            const auto* cell = current.m_definition->m_cells[current.m_index++];
            if (current.m_path->m_size >= 64 || emitted_ >= 100000) throw HierarchyLimit{};
            const auto found = snapshot_.m_modules.find(cell->At("moduleName").AsString());
            if (found == snapshot_.m_modules.end()) continue;
            auto& target = Definition(found->first);
            bool cycle = false;
            for (auto ancestor = current.m_path; ancestor; ancestor = ancestor->m_parent)
                if (ancestor->m_module == target.m_module) { cycle = true; break; }
            auto path = std::make_shared<const HierarchyPath>(HierarchyPath{&cell->At("canonicalId"), target.m_module, current.m_path, current.m_path->m_size + 1});
            row = HierarchyRow{cell, &target, path, cycle};
            const auto level = current.m_level + 1;
            if (level < depth_ && !cycle) {
                if (path->m_size < 64) queue_.push_back(Pending{&target, std::move(path), 0, level});
                else if (target.m_hasAvailableChildren) depthLimited_ = true;
            }
            ++emitted_;
            return true;
        }
        if (depthLimited_) throw HierarchyLimit{};
        return false;
    }
private:
    struct Pending {
        HierarchyDefinition* m_definition;
        std::shared_ptr<const HierarchyPath> m_path;
        std::size_t m_index;
        std::int64_t m_level;
    };
    const Snapshot& snapshot_;
    const RequestCancelToken& token_;
    std::int64_t depth_;
    std::map<const Json*, HierarchyDefinition> definitions_;
    std::deque<Pending> queue_;
    std::size_t work_ = 0, emitted_ = 0, comparisons_ = 0;
    bool depthLimited_ = false;
    void Spend() {
        if ((++work_ & 63) == 0) CheckCancelled(token_);
        if (work_ > 1000000) throw HierarchyLimit{};
    }
    HierarchyDefinition& Definition(const std::string& name) {
        const auto source = snapshot_.m_modules.find(name);
        if (source == snapshot_.m_modules.end()) throw ProviderError("OBJECT_NOT_FOUND", "Occurrence module is unavailable", "ResolveOccurrence");
        const auto known = definitions_.find(&source->second);
        if (known != definitions_.end()) return known->second;
        HierarchyDefinition definition{&source->first, &source->second, {}};
        for (const auto& cell : source->second.At("cells").AsArray()) {
            Spend();
            if (cell.At("isHinst").AsBool()) {
                ++definition.m_children;
                if (!cell.At("moduleName").IsNull()) {
                    definition.m_cells.push_back(&cell);
                    if (snapshot_.m_modules.count(cell.At("moduleName").AsString())) definition.m_hasAvailableChildren = true;
                }
            } else ++definition.m_leaves;
        }
        return definitions_.emplace(&source->second, std::move(definition)).first->second;
    }
    void Sort(HierarchyDefinition& definition) {
        if (definition.m_sorted) return;
        std::sort(definition.m_cells.begin(), definition.m_cells.end(), [&](const Json* left, const Json* right) {
            if ((++comparisons_ & 63) == 0) CheckCancelled(token_);
            return left->At("canonicalId").AsString() < right->At("canonicalId").AsString();
        });
        definition.m_sorted = true;
    }
};
// Count the same JSON spelling, UTF-16 text, values and depth as Json::Encode,
// before any selected node/path/binding is copied. Include the actual JSON-RPC
// envelope so a long request id cannot invalidate an otherwise resumable page.
class HierarchySize {
public:
    explicit HierarchySize(const RequestCancelToken& token) : token_(token) {}
    void Add(const HierarchySize& other) { Bytes(other.bytes_); AddCount(text_, other.text_, Json::MaxText); AddCount(values_, other.values_, Json::MaxValues); }
    void Bytes(std::size_t count) { AddCount(bytes_, count, Json::MaxBytes); }
    void Container(unsigned depth, std::size_t size) { ValueStart(depth); Bytes(2 + (size ? size - 1 : 0)); }
    void Key(const std::string& key) {
        if (key == "__proto__" || key == "constructor" || key == "prototype") throw HierarchyLimit{};
        StringText(key); Bytes(1);
    }
    void String(const std::string& value, unsigned depth) { ValueStart(depth); StringText(value); }
    void Value(const Json& value, unsigned depth) {
        if (value.IsString()) { String(value.AsString(), depth); return; }
        if (value.IsArray()) {
            if (value.AsArray().size() > 200000) throw HierarchyLimit{};
            Container(depth, value.AsArray().size());
            for (const auto& item : value.AsArray()) Value(item, depth + 1);
        } else if (value.IsObject()) {
            Container(depth, value.AsObject().size());
            for (const auto& entry : value.AsObject()) { Key(entry.first); Value(entry.second, depth + 1); }
        } else { ValueStart(depth); Bytes(value.Dump().size()); }
    }
    void Node(const HierarchyRow& row) {
        Container(3, 9);
        for (const auto* key : {"canonicalId", "displayName", "escaped"}) { Key(key); Value(row.m_cell->At(key), 4); }
        Key("moduleName"); String(*row.m_target->m_name, 4);
        Key("canonicalPath"); Container(4, row.m_path->m_size);
        for (auto part = row.m_path; part->m_component; part = part->m_parent) Value(*part->m_component, 5);
        Key("childCount"); Value(Json(std::uint64_t(row.m_target->m_children)), 4);
        Key("leafCount"); Value(Json(std::uint64_t(row.m_target->m_leaves)), 4);
        Key("isCycle"); Value(Json(row.m_cycle), 4);
        Key("parameterBinding"); Value(row.m_cell->At("parameterBinding"), 4);
    }
private:
    RequestCancelToken token_;
    std::size_t bytes_ = 0, text_ = 0, values_ = 0;
    static void AddCount(std::size_t& total, std::size_t count, std::size_t maximum) {
        if (count > maximum - total) throw HierarchyLimit{};
        total += count;
    }
    void ValueStart(unsigned depth) {
        if (depth > 64) throw HierarchyLimit{};
        AddCount(values_, 1, Json::MaxValues);
        if ((values_ & 63) == 0) CheckCancelled(token_);
    }
    void StringText(const std::string& value) {
        const auto length = Json::TextLength(value);
        if (length > 65536) throw HierarchyLimit{};
        AddCount(text_, length, Json::MaxText);
        Bytes(2);
        for (const auto ch : value) {
            const auto byte = static_cast<unsigned char>(ch);
            Bytes(byte < 32 ? 6 : (ch == '"' || ch == '\\' ? 2 : 1));
        }
    }
};
Json HierarchyNode(const HierarchyRow& row, const RequestCancelToken& token) {
    Json::Array path(row.m_path->m_size);
    for (auto part = row.m_path; part->m_component; part = part->m_parent) path[part->m_size - 1] = CopyJsonChecked(*part->m_component, token);
    Json::Object node;
    for (const auto* key : {"canonicalId", "displayName", "escaped", "parameterBinding"}) node.emplace(key, CopyJsonChecked(row.m_cell->At(key), token));
    node.emplace("moduleName", *row.m_target->m_name); node.emplace("canonicalPath", std::move(path));
    node.emplace("childCount", std::uint64_t(row.m_target->m_children)); node.emplace("leafCount", std::uint64_t(row.m_target->m_leaves));
    node.emplace("isCycle", row.m_cycle);
    return node;
}
Json Hierarchy(const Snapshot& snapshot, const Json& params, const Json& id, const RequestCancelToken& token) {
    CheckCancelled(token);
    const auto& root = params.Contains("rootModuleName") ? params.At("rootModuleName").AsString() : snapshot.m_topModules.front();
    // Keep the existing opaque scope format, with UTF-16 units at both ends.
    Json::Array scopeParts;
    scopeParts.emplace_back(snapshot.m_revision); scopeParts.emplace_back(root);
    scopeParts.push_back(CopyJsonChecked(params.At("parentOccurrencePath"), token)); scopeParts.push_back(params.At("depth"));
    const auto cursorScope = Json(std::move(scopeParts)).Dump([&] { CheckCancelled(token); });
    const auto resumableScope = Json::TextLength(cursorScope) <= 4096;
    std::size_t offset = 0;
    if (!params.At("cursor").IsNull()) {
        Text(params.At("cursor"), 4096);
        const auto cursor = Json::Parse(params.At("cursor").AsString());
        Fields(cursor, {"scope", "offset"}); Text(cursor.At("scope"), 4096); Integer(cursor.At("offset"), 0, 100000);
        if (cursor.At("scope").AsString() != cursorScope) Invalid();
        offset = std::size_t(cursor.At("offset").AsInt());
    }
    const auto continuation = [&](std::size_t end) -> Json {
        // An oversized scope is a legitimate, non-resumable budget boundary.
        if (!resumableScope) return nullptr;
        Json::Object cursor; cursor.emplace("scope", cursorScope); cursor.emplace("offset", std::uint64_t(end));
        const auto encoded = Json(std::move(cursor)).Dump();
        return Json::TextLength(encoded) <= 4096 ? Json(encoded) : Json(nullptr);
    };
    const auto headerSize = [&](const Json& next, bool truncated, std::size_t count) {
        HierarchySize size(token);
        size.Container(0, 3);
        size.Key("jsonrpc"); size.String("2.0", 1);
        size.Key("id"); size.Value(id, 1);
        size.Key("result");
        size.Container(1, params.Contains("rootModuleName") ? 6 : 5);
        size.Key("designId"); size.String(snapshot.m_designId, 2);
        size.Key("sourceRevision"); size.Value(Json(snapshot.m_revision), 2);
        size.Key("nodes"); size.Container(2, count);
        size.Key("truncated"); size.Value(Json(truncated), 2);
        size.Key("nextCursor"); size.Value(next, 2);
        if (params.Contains("rootModuleName")) { size.Key("rootModuleName"); size.String(root, 2); }
        return size;
    };
    Json::Array page;
    Json next = nullptr;
    bool truncated = false, limited = false;
    HierarchySize nodesSize(token);
    try {
        HierarchyWalk walk(snapshot, root, params.At("parentOccurrencePath"), params.At("depth").AsInt(), token);
        const auto read = [&](HierarchyRow& row) {
            try { return walk.Next(row); } catch (const HierarchyLimit&) { limited = true; return false; }
        };
        HierarchyRow row;
        for (std::size_t index = 0; index < offset; ++index) {
            if (!read(row)) { if (limited) HierarchyBudgetExceeded(); Invalid(); }
        }
        bool available = read(row);
        const auto limit = std::size_t(params.At("limit").AsInt());
        while (available && page.size() < limit) {
            HierarchyRow lookahead;
            const auto more = read(lookahead);
            auto candidateNext = more ? continuation(offset + page.size() + 1) : Json(nullptr);
            auto candidateSize = nodesSize;
            try {
                candidateSize.Node(row);
                auto total = headerSize(candidateNext, more || limited, page.size() + 1); total.Add(candidateSize);
            } catch (const HierarchyLimit&) {
                if (page.empty()) HierarchyBudgetExceeded();
                // The previously accepted prefix already has its exact cursor.
                break;
            }
            page.push_back(HierarchyNode(row, token));
            nodesSize = candidateSize; next = std::move(candidateNext); truncated = more || limited;
            row = std::move(lookahead); available = more;
        }
        truncated = truncated || limited;
    } catch (const HierarchyLimit&) { if (offset) HierarchyBudgetExceeded(); truncated = true; }
    try { (void)headerSize(next, truncated, page.size()); } catch (const HierarchyLimit&) { HierarchyBudgetExceeded(); }
    CheckCancelled(token);
    Json::Object result;
    result.emplace("designId", snapshot.m_designId); result.emplace("sourceRevision", snapshot.m_revision);
    result.emplace("nodes", std::move(page)); result.emplace("truncated", truncated); result.emplace("nextCursor", std::move(next));
    if (params.Contains("rootModuleName")) result.emplace("rootModuleName", root);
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
        auto result = Dispatch(method, params, id, token, encoded ? &projection : nullptr); CheckCancelled(token);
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
Json Provider::Dispatch(const std::string& method, const Json& params, const Json& id, const RequestCancelToken& token, ModuleProjection* projection) {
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
    if (method == "design.getHierarchy") return Hierarchy(*snapshot, params, id, token);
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
