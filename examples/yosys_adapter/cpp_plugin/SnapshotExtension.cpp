#include "SnapshotExtension.hpp"
#include "Provider.hpp"
#include <algorithm>
#include <numeric>
#include <set>

namespace ngb {
namespace {
constexpr const char* Protocol = "ngb-provider-snapshots/1.0";
[[noreturn]] void Invalid() { throw std::invalid_argument("Invalid snapshot extension parameters"); }
void Fields(const Json& value, std::initializer_list<const char*> names) {
    if (!value.IsObject() || value.AsObject().size() != names.size()) Invalid();
    for (const auto* name : names) if (!value.Contains(name)) Invalid();
}
void Text(const Json& value, std::size_t maximum = 65536) {
    if (!value.IsString() || value.AsString().empty() || Json::TextLength(value.AsString()) > maximum) Invalid();
}
void Integer(const Json& value, std::int64_t minimum, std::int64_t maximum = Json::MaxInteger) {
    if (!value.IsInt() || value.AsInt() < minimum || value.AsInt() > maximum) Invalid();
}
Json ScopeParams(const Json& scope) {
    Fields(scope, {"designId", "sourceRevision", "moduleName", "rootModuleName", "occurrencePath"});
    for (const auto* key : {"designId", "moduleName", "rootModuleName"}) Text(scope.At(key));
    Integer(scope.At("sourceRevision"), 1);
    if (!scope.At("occurrencePath").IsArray() || scope.At("occurrencePath").AsArray().size() > 64) Invalid();
    for (const auto& part : scope.At("occurrencePath").AsArray()) Text(part);
    return Json::Object{{"designId", scope.At("designId")}, {"revision", scope.At("sourceRevision")}, {"moduleName", scope.At("moduleName")},
        {"rootModuleName", scope.At("rootModuleName")}, {"occurrencePath", scope.At("occurrencePath")}};
}
class WorkBudget {
public:
    explicit WorkBudget(RequestCancelToken token) : token_(std::move(token)) { CheckCancelled(token_); }
    void Spend(std::size_t count = 1) {
        if (count > 1000000 - work_) throw ProviderError("BUDGET_EXCEEDED", "Snapshot mapping work budget exceeded", "SnapshotExtension");
        work_ += count;
        if ((work_ & 63) == 0 || count > 1) CheckCancelled(token_);
    }
    std::size_t Symbol(const std::string& id, const Json& declaration) {
        Spend();
        const auto key = Json(Json::Array{id, declaration.At("escaped"), declaration.At("range").IsNull()}).Dump();
        auto found = symbols_.find(key); if (found != symbols_.end()) return found->second;
        const auto index = symbols_.size(); symbols_.emplace(key, index); return index;
    }
private:
    std::size_t work_ = 0;
    RequestCancelToken token_;
    std::map<std::string, std::size_t> symbols_;
};
std::size_t CheckCatalogueResponse(const std::vector<std::shared_ptr<const Snapshot>>& snapshots, std::size_t offset,
    std::size_t end, const RequestCancelToken& token);
Json Catalogue(SnapshotCatalog& catalog, const Json& params, const RequestCancelToken& token) {
    Fields(params, {"designId", "limit", "cursor"}); Text(params.At("designId")); Integer(params.At("limit"), 1, 128);
    const auto snapshots = catalog.List();
    if (snapshots.empty()) throw ProviderError("STALE_REVISION", "Snapshot catalogue is unavailable", "SnapshotExtension::Catalogue");
    const auto current = snapshots.back()->m_revision;
    if (params.At("designId").AsString() != snapshots.back()->m_designId) throw ProviderError("OBJECT_NOT_FOUND", "Unknown design identity", "SnapshotExtension::Catalogue");
    std::size_t offset = 0;
    if (!params.At("cursor").IsNull()) {
        Text(params.At("cursor"), 4096);
        const auto cursor = Json::Parse(params.At("cursor").AsString());
        Fields(cursor, {"revision", "offset"}); Integer(cursor.At("revision"), 1); Integer(cursor.At("offset"), 0);
        if (std::uint64_t(cursor.At("revision").AsInt()) != current)
            throw ProviderError("STALE_REVISION", "Snapshot catalogue changed during pagination", "SnapshotExtension::Catalogue");
        offset = std::size_t(cursor.At("offset").AsInt());
        if (offset >= snapshots.size()) Invalid();
    }
    Json::Array rows;
    const auto end = CheckCatalogueResponse(snapshots, offset,
        std::min(snapshots.size(), offset + std::size_t(params.At("limit").AsInt())), token);
    for (auto index = offset; index < end; ++index) {
        CheckCancelled(token); const auto& snapshot = *snapshots[index];
        Json::Object row;
        row.emplace("info", SnapshotInfo(snapshot, token)); row.emplace("derivation", Strings(snapshot.m_derivation, token));
        row.emplace("rawProcessCount", std::uint64_t(snapshot.m_rawProcessCount));
        if (!snapshot.m_sourcePass.empty()) row["sourcePass"] = snapshot.m_sourcePass;
        rows.emplace_back(std::move(row));
    }
    const bool more = end < snapshots.size();
    Json next = more ? Json(Json(Json::Object{{"revision", current}, {"offset", std::uint64_t(end)}}).Dump()) : Json(nullptr);
    Json::Object result;
    result.emplace("protocol", Protocol); result.emplace("designId", snapshots.back()->m_designId); result.emplace("currentRevision", current);
    result.emplace("snapshots", std::move(rows)); result.emplace("truncated", more); result.emplace("nextCursor", std::move(next));
    return result;
}

using SignalBit = std::pair<std::size_t, std::int64_t>;
struct CellRecord {
    const Json* m_cell;
    std::string m_typeSignature, m_connectionSignature, m_declarationSignature;
    std::set<SignalBit> m_outputs;
};
struct ModuleIndex {
    std::map<std::string, CellRecord> m_cells;
};

Json SignalSignature(const Json& value, const std::map<std::string, Json>& declarations, WorkBudget& budget) {
    budget.Spend();
    if (value.IsNull()) return nullptr;
    const auto kind = value.At("kind").AsString();
    if (kind == "reference") {
        const auto found = declarations.find(value.At("canonicalId").AsString());
        if (found == declarations.end()) throw ProviderError("OBJECT_NOT_FOUND", "Mapping signal declaration is unavailable", "SnapshotExtension");
        Json shape;
        if (!value.At("signalSpan").IsNull()) {
            const auto& span = value.At("signalSpan"); shape = Json::Array{"selected", span.At("left"), span.At("right")};
        } else shape = Json::Array{"whole", found->second.At("range")};
        return Json::Array{"reference", value.At("canonicalId"), value.At("escaped"), shape};
    }
    if (kind == "constant") return Json::Array{"constant", value.At("bits")};
    if (kind == "repeat") return Json::Array{"repeat", value.At("count"), SignalSignature(value.At("item"), declarations, budget)};
    Json::Array items;
    for (const auto& item : value.At("items").AsArray()) items.push_back(SignalSignature(item, declarations, budget));
    return Json::Array{"concat", items};
}
void OutputBits(const Json& signal, const std::map<std::string, Json>& declarations, std::set<SignalBit>& output, WorkBudget& budget) {
    budget.Spend(); const auto kind = signal.At("kind").AsString();
    if (kind == "reference") {
        const auto id = signal.At("canonicalId").AsString(); const auto found = declarations.find(id);
        if (found == declarations.end()) return;
        std::int64_t left = 0, right = 0;
        if (!found->second.At("range").IsNull()) { left = found->second.At("range").At("msb").AsInt(); right = found->second.At("range").At("lsb").AsInt(); }
        if (!signal.At("signalSpan").IsNull()) { left = signal.At("signalSpan").At("left").AsInt(); right = signal.At("signalSpan").At("right").AsInt(); }
        const long double width = std::abs(static_cast<long double>(left) - right) + 1;
        if (width > 65536) throw ProviderError("BUDGET_EXCEEDED", "Mapping signal width budget exceeded", "SnapshotExtension");
        budget.Spend(std::size_t(width));
        const auto symbol = budget.Symbol(id, found->second);
        for (auto index = left;; index += left <= right ? 1 : -1) {
            output.emplace(symbol, index);
            if (index == right) break;
        }
    } else if (kind == "concat") for (const auto& item : signal.At("items").AsArray()) OutputBits(item, declarations, output, budget);
    else if (kind == "repeat") OutputBits(signal.At("item"), declarations, output, budget);
}
ModuleIndex IndexModule(const Json& module, WorkBudget& budget) {
    if (module.At("cells").AsArray().size() > 50000) throw ProviderError("BUDGET_EXCEEDED", "Snapshot mapping cell budget exceeded", "SnapshotExtension");
    std::map<std::string, Json> declarations;
    for (const auto* key : {"nets", "ports"}) for (const auto& declaration : module.At(key).AsArray()) {
        budget.Spend(); declarations.emplace(declaration.At("canonicalId").AsString(), declaration);
    }
    std::map<std::string, std::map<std::string, const Json*>> connections;
    for (const auto& connection : module.At("connections").AsArray()) {
        budget.Spend(); connections[connection.At("cellId").AsString()][connection.At("pinId").AsString()] = &connection.At("signal");
    }
    ModuleIndex result;
    for (const auto& cell : module.At("cells").AsArray()) {
        budget.Spend();
        auto parameters = cell.At("parameterBinding").AsArray();
        std::sort(parameters.begin(), parameters.end(), [](const Json& left, const Json& right) { return left.At("canonicalId").AsString() < right.At("canonicalId").AsString(); });
        Json::Array parametersStable;
        for (const auto& parameter : parameters) { budget.Spend(); parametersStable.emplace_back(Json::Array{parameter.At("canonicalId"), parameter.At("value")}); }
        const auto type = Json(Json::Array{cell.At("type"), cell.At("isHinst"), cell.At("moduleName"), cell.Contains("blackbox") ? cell.At("blackbox") : Json(false), parametersStable}).Dump();
        std::map<std::string, const Json*> pins;
        for (const auto& pin : cell.At("pins").AsArray()) { budget.Spend(); pins.emplace(pin.At("canonicalId").AsString(), &pin); }
        Json::Array pinSignature;
        std::set<SignalBit> outputs;
        const auto connection = connections.find(cell.At("canonicalId").AsString());
        for (const auto& entry : pins) {
            budget.Spend();
            const auto& pin = *entry.second; const Json* signal = nullptr;
            if (connection != connections.end()) { auto found = connection->second.find(entry.first); if (found != connection->second.end()) signal = found->second; }
            Json normalized = signal && !signal->IsNull() ? SignalSignature(*signal, declarations, budget) : Json(nullptr);
            pinSignature.emplace_back(Json::Array{entry.first, pin.At("direction"), pin.At("range"), normalized});
            const auto direction = pin.At("direction").AsString();
            if (signal && !signal->IsNull() && (direction == "output" || direction == "inout")) OutputBits(*signal, declarations, outputs, budget);
        }
        // Full matching also keeps the declaration shapes behind selected
        // references. Change labels follow Compare's connection classifier,
        // which intentionally compares the selected span independently.
        std::set<std::string> used;
        const auto visit = [&](const auto& self, const Json& signal) -> void {
            budget.Spend(); if (signal.IsNull()) return;
            const auto kind = signal.At("kind").AsString();
            if (kind == "reference") used.insert(signal.At("canonicalId").AsString());
            else if (kind == "concat") for (const auto& item : signal.At("items").AsArray()) self(self, item);
            else if (kind == "repeat") self(self, signal.At("item"));
        };
        if (connection != connections.end()) for (const auto& item : connection->second) visit(visit, *item.second);
        Json::Array shapes;
        for (const auto& id : used) { budget.Spend(); const auto& declaration = declarations.at(id); shapes.emplace_back(Json::Array{id, declaration.At("escaped"), declaration.At("range")}); }
        result.m_cells.emplace(cell.At("canonicalId").AsString(), CellRecord{&cell, type, Json(pinSignature).Dump(), Json(shapes).Dump(), std::move(outputs)});
    }
    return result;
}

Json CellRef(const CellRecord& cell, const Json& scope) {
    return Json::Object{{"kind", "cell"}, {"canonicalId", cell.m_cell->At("canonicalId")}, {"displayName", cell.m_cell->At("displayName")}, {"escaped", cell.m_cell->At("escaped")},
        {"moduleName", scope.At("moduleName")}, {"occurrencePath", scope.At("occurrencePath")}, {"signalSpan", nullptr}};
}
class ResponseBudget {
public:
    void Reserve(std::size_t nodes, std::size_t text, std::size_t bytes) {
        if (nodes > Json::MaxValues - nodes_ || text > Json::MaxText - text_ || bytes > Json::MaxBytes - bytes_)
            throw ProviderError("BUDGET_EXCEEDED", "Expanded mapping response budget exceeded", "SnapshotExtension");
        nodes_ += nodes; text_ += text; bytes_ += bytes;
    }
    void Charge(const Json& value) {
        Reserve(1, 0, 16);
        if (value.IsString()) ChargeText(value.AsString());
        else if (value.IsArray()) for (const auto& item : value.AsArray()) Charge(item);
        else if (value.IsObject()) for (const auto& entry : value.AsObject()) { ChargeText(entry.first); Charge(entry.second); }
    }
    void Cell(const CellRecord& cell, const Json& scope) {
        // Preflight every repeated path before allocating CellRef copies. Fixed
        // overhead conservatively includes all field keys/punctuation/scalars.
        Reserve(32, 256, 256);
        Charge(cell.m_cell->At("canonicalId")); Charge(cell.m_cell->At("displayName"));
        Charge(scope.At("moduleName")); Charge(scope.At("occurrencePath"));
    }
private:
    std::size_t nodes_ = 0, text_ = 0, bytes_ = 0;
    void ChargeText(const std::string& value) {
        std::size_t bytes = 2;
        for (const unsigned char ch : value) bytes += ch < 32 ? 6 : ch == '"' || ch == '\\' ? 2 : 1;
        Reserve(0, Json::TextLength(value), bytes);
    }
};
std::size_t CheckCatalogueResponse(const std::vector<std::shared_ptr<const Snapshot>>& snapshots, std::size_t offset,
    std::size_t end, const RequestCancelToken& token) {
    ResponseBudget response;
    response.Reserve(128, 1024, 1024);
    for (auto index = offset; index < end; ++index) {
        CheckCancelled(token); const auto& snapshot = *snapshots[index];
        try {
            response.Reserve(16, 256, 256);
            // Inspect one bounded historical info at a time; don't first
            // accumulate 128 individually valid multi-megabyte info objects.
            response.Charge(SnapshotInfo(snapshot, token));
            response.Charge(Strings(snapshot.m_derivation, token)); response.Charge(snapshot.m_sourcePass);
        } catch (const ProviderError& error) {
            if (error.m_code != "BUDGET_EXCEEDED" || index == offset) throw;
            return index; // A valid smaller page carries its normal cursor.
        }
    }
    return end;
}
Json Mapping(SnapshotCatalog& catalog, const Json& params, const RequestCancelToken& token) {
    Fields(params, {"from", "to"});
    auto fromParams = ScopeParams(params.At("from")), toParams = ScopeParams(params.At("to"));
    if (fromParams.At("designId") != toParams.At("designId")) Invalid();
    auto before = catalog.Acquire(std::uint64_t(fromParams.At("revision").AsInt()));
    auto after = catalog.Acquire(std::uint64_t(toParams.At("revision").AsInt()));
    if (fromParams.At("designId").AsString() != before->m_designId || toParams.At("designId").AsString() != after->m_designId)
        throw ProviderError("OBJECT_NOT_FOUND", "Unknown mapping design identity", "SnapshotExtension::Mapping");
    ValidateModuleScope(*before, fromParams); ValidateModuleScope(*after, toParams);
    WorkBudget budget(token);
    ModuleIndex oldIndex, newIndex;
    try {
        oldIndex = IndexModule(before->m_modules.at(fromParams.At("moduleName").AsString()), budget);
        newIndex = IndexModule(after->m_modules.at(toParams.At("moduleName").AsString()), budget);
    } catch (const std::invalid_argument&) {
        throw ProviderError("BUDGET_EXCEEDED", "Snapshot fingerprint encoding budget exceeded", "SnapshotExtension::Mapping");
    }
    std::vector<std::pair<int, std::string>> names;
    std::map<std::string, std::size_t> oldNodes, newNodes;
    for (const auto& entry : oldIndex.m_cells) { budget.Spend(); oldNodes[entry.first] = names.size(); names.emplace_back(0, entry.first); }
    for (const auto& entry : newIndex.m_cells) { budget.Spend(); newNodes[entry.first] = names.size(); names.emplace_back(1, entry.first); }
    std::vector<std::size_t> parents(names.size()), ranks(names.size()); std::iota(parents.begin(), parents.end(), 0);
    const auto find = [&](std::size_t node) { while (parents[node] != node) { budget.Spend(); parents[node] = parents[parents[node]]; node = parents[node]; } return node; };
    const auto unite = [&](std::size_t left, std::size_t right) { left = find(left); right = find(right); if (left == right) return; if (ranks[left] < ranks[right]) std::swap(left, right); parents[right] = left; if (ranks[left] == ranks[right]) ++ranks[left]; };
    std::set<std::string> oldRemaining, newRemaining;
    for (const auto& entry : oldIndex.m_cells) oldRemaining.insert(entry.first);
    for (const auto& entry : newIndex.m_cells) newRemaining.insert(entry.first);
    for (const auto& old : oldIndex.m_cells) {
        budget.Spend(); const auto found = newIndex.m_cells.find(old.first);
        if (found != newIndex.m_cells.end() && old.second.m_cell->At("escaped") == found->second.m_cell->At("escaped")) {
            unite(oldNodes.at(old.first), newNodes.at(old.first)); oldRemaining.erase(old.first); newRemaining.erase(old.first);
        }
    }
    const auto full = [](const CellRecord& cell) { return std::to_string(cell.m_typeSignature.size()) + ":" + cell.m_typeSignature +
        std::to_string(cell.m_connectionSignature.size()) + ":" + cell.m_connectionSignature + cell.m_declarationSignature; };
    std::map<std::string, std::vector<std::string>> oldSignatures, newSignatures;
    for (const auto& id : oldRemaining) { budget.Spend(); oldSignatures[full(oldIndex.m_cells.at(id))].push_back(id); }
    for (const auto& id : newRemaining) { budget.Spend(); newSignatures[full(newIndex.m_cells.at(id))].push_back(id); }
    for (const auto& entry : oldSignatures) {
        budget.Spend(); const auto found = newSignatures.find(entry.first);
        if (entry.second.size() == 1 && found != newSignatures.end() && found->second.size() == 1) {
            unite(oldNodes.at(entry.second.front()), newNodes.at(found->second.front())); oldRemaining.erase(entry.second.front()); newRemaining.erase(found->second.front());
        }
    }
    struct OutputBucket { std::vector<std::size_t> m_nodes; bool m_joined = false; };
    std::map<SignalBit, OutputBucket> allOutputs, remainingOutputs;
    for (const auto& entry : newIndex.m_cells) for (const auto& bit : entry.second.m_outputs) {
        budget.Spend();
        if (!oldRemaining.empty()) allOutputs[bit].m_nodes.push_back(newNodes.at(entry.first));
        if (newRemaining.count(entry.first)) remainingOutputs[bit].m_nodes.push_back(newNodes.at(entry.first));
    }
    for (const auto& entry : oldIndex.m_cells) {
        auto& outputIndex = oldRemaining.count(entry.first) ? allOutputs : remainingOutputs;
        if (outputIndex.empty()) continue;
        for (const auto& bit : entry.second.m_outputs) {
            budget.Spend(); const auto found = outputIndex.find(bit); if (found == outputIndex.end()) continue;
            auto& bucket = found->second;
            // Return a component, never its Cartesian pairs. Link each output
            // bucket once as a star, then attach old drivers in O(1) unions.
            if (!bucket.m_joined) {
                for (std::size_t i = 1; i < bucket.m_nodes.size(); ++i) { budget.Spend(); unite(bucket.m_nodes.front(), bucket.m_nodes[i]); }
                bucket.m_joined = true;
            }
            budget.Spend(); unite(oldNodes.at(entry.first), bucket.m_nodes.front());
        }
    }
    std::map<std::size_t, std::pair<std::vector<std::string>, std::vector<std::string>>> groups;
    for (std::size_t i = 0; i < names.size(); ++i) { budget.Spend(); auto& group = groups[find(i)]; (names[i].first == 0 ? group.first : group.second).push_back(names[i].second); }
    std::vector<std::pair<std::vector<std::string>, std::vector<std::string>>> ordered;
    for (auto& entry : groups) ordered.push_back(std::move(entry.second));
    std::sort(ordered.begin(), ordered.end());
    ResponseBudget responseBudget;
    responseBudget.Reserve(128, 1024, 1024);
    responseBudget.Charge(params.At("from")); responseBudget.Charge(params.At("to"));
    Json::Array rows;
    for (const auto& group : ordered) {
        budget.Spend(); Json::Array from, to;
        responseBudget.Reserve(16, 256, 256);
        for (const auto& id : group.first) { budget.Spend(); responseBudget.Cell(oldIndex.m_cells.at(id), params.At("from")); }
        for (const auto& id : group.second) { budget.Spend(); responseBudget.Cell(newIndex.m_cells.at(id), params.At("to")); }
        for (const auto& id : group.first) { budget.Spend(); from.push_back(CellRef(oldIndex.m_cells.at(id), params.At("from"))); }
        for (const auto& id : group.second) { budget.Spend(); to.push_back(CellRef(newIndex.m_cells.at(id), params.At("to"))); }
        std::string change;
        if (from.empty()) change = "added";
        else if (to.empty()) change = "removed";
        else if (from.size() != 1 || to.size() != 1) change = "restructured";
        else {
            const auto& left = oldIndex.m_cells.at(group.first.front()); const auto& right = newIndex.m_cells.at(group.second.front());
            if (left.m_typeSignature != right.m_typeSignature) change = "replaced";
            else if (left.m_connectionSignature != right.m_connectionSignature) change = "rewired";
        }
        Json::Object row;
        row.emplace("id", "yosys-structural-" + std::to_string(rows.size())); row.emplace("from", std::move(from)); row.emplace("to", std::move(to));
        if (!change.empty()) row["change"] = change;
        rows.emplace_back(std::move(row));
    }
    CheckCancelled(token);
    Json::Object mapping;
    mapping.emplace("version", 1); mapping.emplace("from", CopyJsonChecked(params.At("from"), token)); mapping.emplace("to", CopyJsonChecked(params.At("to"), token));
    mapping.emplace("groups", std::move(rows));
    Json::Object result; result.emplace("protocol", Protocol); result.emplace("mapping", std::move(mapping));
    return result;
}
} // namespace
Json DispatchSnapshotExtension(SnapshotCatalog& catalog, const std::string& method, const Json& params, const RequestCancelToken& token) {
    CheckCancelled(token);
    if (method == "design.listRevisions") return Catalogue(catalog, params, token);
    if (method == "design.getRevisionMapping") return Mapping(catalog, params, token);
    throw std::invalid_argument("Unknown snapshot extension method");
}
} // namespace ngb
