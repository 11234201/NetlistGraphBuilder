#include "SubgraphTracer.hpp"
#include <algorithm>
#include <deque>
#include <numeric>
#include <set>
#include <string_view>
#include <tuple>

namespace ngb {
namespace {
// Views point only into declarations_'s std::map keys, populated before any
// expansion and alive for the entire query. A long name is never copied per bit.
using Bit = std::pair<std::string_view, std::int64_t>;
struct BitLess {
    bool operator()(const Bit& left, const Bit& right) const {
        // All views come from stable, interned declaration keys. A wide bus
        // must not compare the same 64 KiB name again for every bit lookup.
        if (left.first.data() != right.first.data()) {
            const auto order = left.first.compare(right.first);
            if (order != 0) return order < 0;
        }
        return left.second < right.second;
    }
};
constexpr std::size_t MaxWork = 1000000;

// Whole-object boundary refs repeat the occurrence path. Preflight that
// expansion before allocating each ref, independently of graph walk work.
class BoundaryResponseBudget {
public:
    explicit BoundaryResponseBudget(RequestCancelToken token) : token_(std::move(token)) {}
    void Declaration(const Json& declaration, const Json& module) {
        Reserve(16, 256, 512); // Fixed ref/boundary keys, punctuation and scalars.
        Charge(declaration.At("canonicalId")); Charge(declaration.At("displayName"));
        Charge(module.At("canonicalId")); Charge(module.At("occurrencePath"));
    }
    void ExistingRef(const Json& ref) { Reserve(16, 256, 512); Charge(ref); }
    void CompleteResult(const Json& result) { Charge(result); }
private:
    RequestCancelToken token_;
    std::size_t values_ = 0, characters_ = 0, bytes_ = 0;
    void Reserve(std::size_t values, std::size_t characters, std::size_t bytes) {
        CheckCancelled(token_);
        if (values > Json::MaxValues - values_ || characters > Json::MaxText - characters_ || bytes > Json::MaxBytes - bytes_)
            throw ProviderError("BUDGET_EXCEEDED", "Expanded trace boundary response budget exceeded", "SubgraphTracer");
        values_ += values; characters_ += characters; bytes_ += bytes;
    }
    void Text(const std::string& value) {
        std::size_t bytes = 2;
        for (const unsigned char ch : value) bytes += ch < 32 ? 6 : ch == '"' || ch == '\\' ? 2 : 1;
        Reserve(0, Json::TextLength(value), bytes);
    }
    void Charge(const Json& value) {
        Reserve(1, 0, 16);
        if (value.IsString()) Text(value.AsString());
        else if (value.IsArray()) for (const auto& item : value.AsArray()) Charge(item);
        else if (value.IsObject()) for (const auto& entry : value.AsObject()) { Text(entry.first); Charge(entry.second); }
    }
};

class TraceGraph {
public:
    TraceGraph(const Json& module, const RequestCancelToken& token, bool pathQuery) : module_(module), token_(token) {
        for (const auto* key : {"nets", "ports"}) for (const auto& decl : module.At(key).AsArray()) {
            Spend(); declarations_[decl.At("canonicalId").AsString()] = &decl;
        }
        for (const auto& assign : module.At("assigns").AsArray()) {
            auto lhs = Bits(assign.At("lhs")), rhs = Bits(assign.At("rhs"));
            if (pathQuery) {
                // Reuse the expanded bits, never the spelling of a long name.
                // A retained packed assignment must keep all of its drivers.
                auto& bits = assignmentBits_.emplace_back();
                for (const auto* side : {&lhs, &rhs}) for (const auto& bit : *side) {
                    CheckCancelled(token_);
                    if (!bit.first.empty()) bits.push_back(Index(bit));
                }
            }
            const auto width = std::min(lhs.size(), rhs.size());
            // Match least-significant bits when source widths differ.
            for (std::size_t i = 0; i < width; ++i) {
                Spend();
                const auto& a = lhs[lhs.size() - i - 1]; const auto& b = rhs[rhs.size() - i - 1];
                if (!a.first.empty() && !b.first.empty()) Union(Index(a), Index(b));
            }
        }
        std::vector<const Json*> sortedCells, sortedPorts;
        for (const auto& cell : module.At("cells").AsArray()) sortedCells.push_back(&cell);
        for (const auto& port : module.At("ports").AsArray()) sortedPorts.push_back(&port);
        const auto ordered = [](const Json* left, const Json* right) { return left->At("canonicalId").AsString() < right->At("canonicalId").AsString(); };
        std::sort(sortedCells.begin(), sortedCells.end(), ordered); std::sort(sortedPorts.begin(), sortedPorts.end(), ordered);
        for (const auto* cellPointer : sortedCells) {
            const auto& cell = *cellPointer;
            Spend(); const auto index = nodes_.size();
            nodes_.push_back(Node{&cell, "cell", {}, {}}); cells_[cell.At("canonicalId").AsString()] = index;
            auto& pins = pinDirections_[cell.At("canonicalId").AsString()];
            for (const auto& pin : cell.At("pins").AsArray()) { Spend(); pins.emplace(pin.At("canonicalId").AsString(), pin.At("direction").AsString()); }
        }
        for (const auto* portPointer : sortedPorts) {
            const auto& port = *portPointer;
            Spend(); const auto index = nodes_.size();
            nodes_.push_back(Node{&port, "port", {}, {}}); ports_[port.At("canonicalId").AsString()] = index;
            auto signal = port.AsObject(); signal.erase("direction"); signal.erase("range"); signal.erase("sourceRef"); signal["kind"] = "reference";
            const auto direction = port.At("direction").AsString();
            Connect(index, Json(std::move(signal)), direction == "input" ? "output" : direction == "output" ? "input" : direction);
        }
        for (const auto& connection : module.At("connections").AsArray()) {
            Spend(); const auto cell = cells_.find(connection.At("cellId").AsString());
            if (cell == cells_.end() || connection.At("signal").IsNull()) continue;
            const auto& pins = pinDirections_.at(connection.At("cellId").AsString());
            const auto pin = pins.find(connection.At("pinId").AsString());
            if (pin == pins.end()) throw ProviderError("OBJECT_NOT_FOUND", "Snapshot connection has no formal pin", "SubgraphTracer");
            Connect(cell->second, connection.At("signal"), pin->second);
        }
    }
    std::set<std::size_t> Resolve(const Json& refs, bool start, bool end) {
        std::set<std::size_t> result;
        for (const auto& ref : refs.AsArray()) {
            Spend();
            if (ref.At("moduleName") != module_.At("canonicalId") || ref.At("occurrencePath") != module_.At("occurrencePath"))
                throw ProviderError("OBJECT_NOT_FOUND", "Trace object belongs to another occurrence", "SubgraphTracer::Resolve");
            const auto kind = ref.At("kind").AsString(), id = ref.At("canonicalId").AsString();
            if (kind == "cell" || kind == "pin") {
                const auto found = cells_.find(id);
                if (found == cells_.end()) Missing();
                const auto& declaration = *nodes_[found->second].m_declaration;
                Identity(ref, declaration);
                if (kind == "pin") {
                    if (!ref.Contains("terminalId")) Missing();
                    const auto& pins = declaration.At("pins").AsArray();
                    if (std::none_of(pins.begin(), pins.end(), [&](const Json& pin) { return pin.At("canonicalId") == ref.At("terminalId"); })) Missing();
                    // The local cell graph has no separate pin vertices. Reject
                    // bit/pin checkpoints rather than silently broadening them.
                    throw ProviderError("OBJECT_NOT_FOUND", "Pin-specific tracing is not supported by this local reference tracer", "SubgraphTracer::Resolve");
                }
                if (!ref.At("signalSpan").IsNull() || ref.Contains("terminalId")) Missing();
                result.insert(found->second);
            } else if (kind == "net" || kind == "port") {
                if (ref.Contains("terminalId")) Missing();
                const auto found = declarations_.find(id);
                if (found == declarations_.end() || (kind == "port" && !ports_.count(id))) Missing();
                Identity(ref, *found->second);
                if (kind == "port") {
                    // Preserve typed endpoints. A whole port is a vertex; a
                    // selected port bit needs a bit-state tracer, absent here.
                    if (!ref.At("signalSpan").IsNull()) Missing();
                    result.insert(ports_.at(id)); continue;
                }
                auto signal = Json::Object{{"kind", "reference"}, {"canonicalId", id}, {"displayName", ref.At("displayName")}, {"escaped", ref.At("escaped")}, {"signalSpan", ref.At("signalSpan")}};
                for (const auto& bit : Bits(signal)) {
                    if (bit.first.empty()) continue;
                    auto index = Root(Index(bit));
                    if (start) AddBucket(loads_, index, result);
                    if (end) AddBucket(drivers_, index, result);
                }
            } else Missing();
        }
        return result;
    }
    std::set<std::size_t> Neighbors(std::size_t node, bool downstream) {
        std::set<std::size_t> result;
        const auto& bits = downstream ? nodes_[node].m_outputs : nodes_[node].m_inputs;
        for (const auto bit : bits) { Spend(); AddBucket(downstream ? loads_ : drivers_, bit, result); }
        result.erase(node); return result;
    }
    std::size_t Size() const { return nodes_.size(); }
    Json::Array PathAssignments(const std::set<std::size_t>& selected) {
        Json::Array assignments;
        if (selected.empty() || assignmentBits_.empty()) return assignments;
        // Project after the walk. A packed record links its dependencies for
        // retention only, never for reachability between different bit lanes.
        std::map<std::size_t, std::vector<std::size_t>> records;
        for (std::size_t i = 0; i < assignmentBits_.size(); ++i) {
            for (auto& bit : assignmentBits_[i]) {
                Spend(); bit = Root(bit);
                records[bit].push_back(i);
            }
        }
        std::vector<std::size_t> pending;
        for (const auto node : selected) {
            const auto& item = nodes_[node];
            for (const auto* side : {&item.m_inputs, &item.m_outputs})
                for (const auto bit : *side) { Spend(); pending.push_back(bit); }
        }
        std::vector<bool> keep(assignmentBits_.size());
        while (!pending.empty()) {
            Spend();
            auto bucket = records.find(pending.back()); pending.pop_back();
            if (bucket == records.end()) continue;
            for (auto index : bucket->second) {
                Spend();
                if (keep[index]) continue;
                keep[index] = true;
                const auto& bits = assignmentBits_[index];
                pending.insert(pending.end(), bits.begin(), bits.end());
            }
            records.erase(bucket);
        }
        for (std::size_t i = 0; i < keep.size(); ++i) {
            CheckCancelled(token_);
            if (keep[i]) assignments.push_back(CopyJsonChecked(module_.At("assigns").AsArray()[i], token_));
        }
        return assignments;
    }
    const Json& Declaration(std::size_t node) const { return *nodes_[node].m_declaration; }
    const std::string& Kind(std::size_t node) const { return nodes_[node].m_kind; }
    void Spend(std::size_t count = 1) {
        if (count > MaxWork - work_) throw ProviderError("BUDGET_EXCEEDED", "Trace connectivity work budget exceeded", "SubgraphTracer");
        work_ += count;
        if ((work_ & 63) == 0 || count > 1) CheckCancelled(token_);
    }
private:
    struct Node { const Json* m_declaration; std::string m_kind; std::set<std::size_t> m_inputs, m_outputs; };
    const Json& module_;
    RequestCancelToken token_;
    std::size_t work_ = 0;
    std::map<std::string, const Json*> declarations_;
    std::map<Bit, std::size_t, BitLess> indices_;
    std::vector<std::size_t> parents_, ranks_;
    std::vector<std::vector<std::size_t>> assignmentBits_;
    std::vector<Node> nodes_;
    std::map<std::string, std::size_t> cells_, ports_;
    std::map<std::string, std::map<std::string, std::string>> pinDirections_;
    std::map<std::size_t, std::set<std::size_t>> drivers_, loads_;
    [[noreturn]] static void Missing() { throw ProviderError("OBJECT_NOT_FOUND", "Trace object is not present in the requested scope", "SubgraphTracer::Resolve"); }
    static void Identity(const Json& ref, const Json& declaration) {
        if (ref.At("escaped") != declaration.At("escaped") || ref.At("displayName") != declaration.At("displayName")) Missing();
    }
    std::size_t Index(const Bit& bit) {
        auto found = indices_.find(bit); if (found != indices_.end()) return found->second;
        const auto index = parents_.size(); indices_[bit] = index; parents_.push_back(index); ranks_.push_back(0); return index;
    }
    std::size_t Root(std::size_t index) {
        while (parents_[index] != index) { Spend(); parents_[index] = parents_[parents_[index]]; index = parents_[index]; } return index;
    }
    void Union(std::size_t left, std::size_t right) {
        left = Root(left); right = Root(right); if (left == right) return;
        if (ranks_[left] < ranks_[right]) std::swap(left, right);
        parents_[right] = left; if (ranks_[left] == ranks_[right]) ++ranks_[left];
    }
    std::vector<Bit> Bits(const Json& signal) {
        Spend(); std::vector<Bit> result;
        const auto kind = signal.At("kind").AsString();
        if (kind == "constant") return std::vector<Bit>(signal.At("bits").AsString().size());
        if (kind == "reference") {
            auto found = declarations_.find(signal.At("canonicalId").AsString()); if (found == declarations_.end()) Missing();
            const auto& declaration = *found->second; const auto& range = declaration.At("range");
            std::int64_t left = 0, right = 0;
            if (!range.IsNull()) { left = range.At("msb").AsInt(); right = range.At("lsb").AsInt(); }
            if (!signal.At("signalSpan").IsNull()) {
                const auto& span = signal.At("signalSpan");
                if (range.IsNull() || span.At("signalId") != declaration.At("canonicalId")) Missing();
                const auto low = std::min(left, right), high = std::max(left, right);
                left = span.At("left").AsInt(); right = span.At("right").AsInt();
                if (left < low || left > high || right < low || right > high) Missing();
            }
            const auto width = std::uint64_t(std::abs(left - right)) + 1;
            if (width > 65536) throw ProviderError("BUDGET_EXCEEDED", "Trace signal width exceeded", "SubgraphTracer");
            Spend(std::size_t(width)); result.reserve(std::size_t(width));
            for (std::int64_t index = left;; index += left <= right ? 1 : -1) { result.emplace_back(found->first, index); if (index == right) break; }
        } else if (kind == "concat") {
            for (const auto& item : signal.At("items").AsArray()) {
                auto bits = Bits(item); if (bits.size() > 65536 - result.size()) throw ProviderError("BUDGET_EXCEEDED", "Trace signal width exceeded", "SubgraphTracer");
                result.insert(result.end(), bits.begin(), bits.end());
            }
        } else if (kind == "repeat") {
            auto bits = Bits(signal.At("item")); const auto count = signal.At("count").AsInt();
            if (count < 1 || std::uint64_t(count) > 65536 || bits.size() * std::uint64_t(count) > 65536) throw ProviderError("BUDGET_EXCEEDED", "Trace signal width exceeded", "SubgraphTracer");
            Spend(bits.size() * std::size_t(count));
            for (std::int64_t i = 0; i < count; ++i) result.insert(result.end(), bits.begin(), bits.end());
        } else Missing();
        return result;
    }
    void Connect(std::size_t node, const Json& signal, const std::string& direction) {
        for (const auto& bit : Bits(signal)) {
            Spend(); if (bit.first.empty()) continue; const auto index = Root(Index(bit));
            if (direction == "input" || direction == "inout" || direction == "unknown") { nodes_[node].m_inputs.insert(index); loads_[index].insert(node); }
            if (direction == "output" || direction == "inout" || direction == "unknown") { nodes_[node].m_outputs.insert(index); drivers_[index].insert(node); }
        }
    }
    void AddBucket(const std::map<std::size_t, std::set<std::size_t>>& buckets, std::size_t bit, std::set<std::size_t>& result) {
        const auto found = buckets.find(bit); if (found == buckets.end()) return;
        for (const auto node : found->second) { Spend(); result.insert(node); }
    }
};

Json Ref(const Json& declaration, const std::string& kind, const Json& module) {
    Json::Object ref;
    ref.emplace("canonicalId", declaration.At("canonicalId")); ref.emplace("displayName", declaration.At("displayName"));
    ref.emplace("escaped", declaration.At("escaped")); ref.emplace("kind", kind); ref.emplace("moduleName", module.At("canonicalId"));
    ref.emplace("occurrencePath", module.At("occurrencePath")); ref.emplace("signalSpan", nullptr);
    return ref;
}
} // namespace

Json SubgraphTracer::Trace(const Json& module, const Json& params, const RequestCancelToken& token) {
    return Trace(CopyJsonChecked(module, token), params, token);
}
Json SubgraphTracer::Trace(Json&& module, const Json& params, const RequestCancelToken& token) {
    CheckCancelled(token);
    if (params.Contains("through") && !params.At("through").AsArray().empty())
        throw std::invalid_argument("Ordered checkpoints are unsupported");
    const bool pathQuery = params.At("queryKind").AsString() == "path";
    TraceGraph graph(module, token, pathQuery);
    const auto budget = std::size_t(params.At("maxNodes").AsInt());
    std::set<std::size_t> selected;
    Json::Array boundaries;
    BoundaryResponseBudget boundaryBudget(token);
    bool truncated = false;
    const auto select = [&](std::size_t node) {
        if (selected.count(node)) return true;
        if (selected.size() >= budget) { truncated = true; return false; }
        selected.insert(node); return true;
    };
    try {
        if (!pathQuery) {
            auto roots = graph.Resolve(params.At("roots"), true, true);
            for (auto node : roots) select(node);
            for (bool downstream : {false, true}) {
                const auto depth = params.At(downstream ? "fanoutDepth" : "faninDepth").AsInt();
                std::deque<std::pair<std::size_t, std::int64_t>> queue;
                std::set<std::size_t> visited;
                for (auto node : roots) if (selected.count(node)) { queue.emplace_back(node, 0); visited.insert(node); }
                while (!queue.empty()) {
                    graph.Spend(); const auto item = queue.front(); queue.pop_front();
                    if (item.second >= depth) continue;
                    for (auto next : graph.Neighbors(item.first, downstream)) if (visited.insert(next).second) {
                        if (select(next)) queue.emplace_back(next, item.second + 1);
                    }
                }
            }
        } else {
            auto starts = graph.Resolve(params.At("starts"), true, false), ends = graph.Resolve(params.At("ends"), false, true);
            std::deque<std::size_t> queue;
            std::map<std::size_t, std::size_t> predecessor;
            for (auto start : starts) { queue.push_back(start); predecessor.emplace(start, graph.Size()); }
            std::size_t reached = graph.Size();
            while (!queue.empty()) {
                graph.Spend(); const auto current = queue.front(); queue.pop_front();
                if (ends.count(current)) { reached = current; break; }
                for (auto next : graph.Neighbors(current, true)) if (predecessor.emplace(next, current).second) queue.push_back(next);
            }
            if (reached != graph.Size()) {
                std::vector<std::size_t> path;
                for (auto node = reached; node != graph.Size(); node = predecessor.at(node)) path.push_back(node);
                if (path.size() > budget) truncated = true;
                // A path is atomic: never call a prefix a complete path.
                if (!truncated) for (auto node : path) select(node);
            }
        }
    } catch (const ProviderError& error) {
        if (error.m_code != "BUDGET_EXCEEDED") throw;
        truncated = true;
    }
    CheckCancelled(token);
    if (pathQuery) module["assigns"] = graph.PathAssignments(selected);
    const bool emptyPath = pathQuery && selected.empty();
    Json::Array cells, ports, nets, connections;
    // The rvalue overload may receive a copy of an acquired module. Only
    // nets need writable storage here; detaching them must stay cancellable.
    const Json& source = module;
    if (!emptyPath) {
        auto& declarations = module.At("nets");
        if (declarations.IsFrozenArray()) declarations = CopyJsonChecked(declarations, token);
        nets = std::move(declarations.AsArray());
    }
    std::set<std::string> keptCells, netNames;
    for (const auto& net : nets) { CheckCancelled(token); netNames.insert(net.At("canonicalId").AsString()); }
    for (auto node : selected) {
        const auto& declaration = graph.Declaration(node);
        if (graph.Kind(node) == "cell") {
            cells.push_back(CopyJsonChecked(declaration, token)); keptCells.insert(declaration.At("canonicalId").AsString());
            if ((declaration.Contains("blackbox") && declaration.At("blackbox").AsBool()) || declaration.At("isHinst").AsBool()) {
                boundaryBudget.Declaration(declaration, module);
                Json::Object boundary;
                boundary.emplace("objectRef", Ref(declaration, "cell", module));
                boundary.emplace("reason", declaration.Contains("blackbox") && declaration.At("blackbox").AsBool() ? "blackbox" : "unsupported");
                boundaries.emplace_back(std::move(boundary));
            }
        } else ports.push_back(CopyJsonChecked(declaration, token));
    }
    if (!emptyPath) for (const auto& port : source.At("ports").AsArray()) {
        CheckCancelled(token);
        if (!netNames.count(port.At("canonicalId").AsString())) {
            auto net = CopyJsonChecked(port, token); net.AsObject().erase("direction"); net.AsObject().erase("sourceRef"); net["declaredKind"] = "port"; nets.emplace_back(std::move(net));
        }
    }
    if (!keptCells.empty()) for (const auto& connection : source.At("connections").AsArray()) {
        CheckCancelled(token);
        if (keptCells.count(connection.At("cellId").AsString())) connections.push_back(CopyJsonChecked(connection, token));
    }
    if (truncated) {
        const auto* refs = params.Contains("roots") ? &params.At("roots") : &params.At("starts");
        if (!refs->AsArray().empty()) {
            boundaryBudget.ExistingRef(refs->AsArray().front());
            Json::Object boundary;
            boundary.emplace("objectRef", CopyJsonChecked(refs->AsArray().front(), token)); boundary.emplace("reason", "budget");
            boundaries.emplace_back(std::move(boundary));
        }
    }
    module["cells"] = std::move(cells); module["ports"] = std::move(ports); module["nets"] = std::move(nets); module["connections"] = std::move(connections);
    Json::Object result;
    result.emplace("designId", module.At("designId")); result.emplace("sourceRevision", module.At("sourceRevision"));
    result.emplace("module", std::move(module)); result.emplace("boundaries", std::move(boundaries)); result.emplace("truncated", truncated);
    if (params.Contains("rootModuleName")) result["rootModuleName"] = params.At("rootModuleName");
    Json response(std::move(result));
    BoundaryResponseBudget completeBudget(token); completeBudget.CompleteResult(response);
    return response;
}
} // namespace ngb
