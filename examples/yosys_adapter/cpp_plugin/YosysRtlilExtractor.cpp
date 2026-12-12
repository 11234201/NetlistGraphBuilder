#include "YosysRtlilExtractor.hpp"
#include "kernel/yosys.h"
#include "kernel/sigtools.h"
#include "kernel/celltypes.h"
#include <algorithm>
#include <map>
#include <set>
#include <string_view>

namespace ngb {
namespace {

using namespace Yosys;
using Object = Json::Object;
using Array = Json::Array;

constexpr std::size_t MaxWork = 1000000;
constexpr int MaxWidth = 65536;

class ExtractionBudget {
public:
    void Spend(std::size_t count = 1) {
        if (count > MaxWork - work_)
            throw ExtractionError("YOSYS_EXTRACTION_BUDGET", "RTLIL extraction work budget exceeded");
        work_ += count;
    }
private:
    std::size_t work_ = 0;
};

std::string Canonical(RTLIL::IdString name) {
    auto result = RTLIL::unescape_id(name);
    if (result.empty() || Json::TextLength(result) > 65536)
        throw ExtractionError("YOSYS_IDENTITY_UNSUPPORTED", "RTLIL identity exceeds the Provider budget");
    return result;
}

bool IsOrdinary(const std::string& name) {
    auto letter = [](unsigned char ch) { return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch == '_'; };
    if (name.empty() || !letter(static_cast<unsigned char>(name.front()))) return false;
    return std::all_of(name.begin() + 1, name.end(), [&](unsigned char ch) {
        return letter(ch) || (ch >= '0' && ch <= '9') || ch == '$';
    });
}

Object Identity(const std::string& name) {
    bool escaped = !IsOrdinary(name);
    return {{"canonicalId", name}, {"displayName", escaped ? "\\" + name + " " : name}, {"escaped", escaped}};
}

Json Range(RTLIL::Wire* wire) {
    if (wire->width < 1 || wire->width > MaxWidth)
        throw ExtractionError("YOSYS_VECTOR_BUDGET", "RTLIL vector width exceeds the Provider budget");
    if (wire->width == 1 && wire->start_offset == 0 && !wire->upto) return nullptr;
    auto offset = static_cast<std::int64_t>(wire->start_offset);
    auto end = offset + wire->width - 1;
    return Object{{"msb", wire->upto ? offset : end}, {"lsb", wire->upto ? end : offset}};
}

Json Span(const std::string& name, const Json& range) {
    if (range.IsNull()) return nullptr;
    return Object{{"signalId", name}, {"left", range.At("msb")}, {"right", range.At("lsb")}};
}

Json Reference(const std::string& name, const Json& selected) {
    auto result = Identity(name);
    result.emplace("kind", "reference");
    result.emplace("signalSpan", selected);
    return result;
}

std::string Direction(RTLIL::Wire* wire) {
    return wire->port_input ? (wire->port_output ? "inout" : "input") : (wire->port_output ? "output" : "unknown");
}

char StateCharacter(RTLIL::State state) {
    if (state == RTLIL::State::S0) return '0';
    if (state == RTLIL::State::S1) return '1';
    if (state == RTLIL::State::Sz) return 'z';
    return 'x';
}

Array Parameters(const dict<RTLIL::IdString, RTLIL::Const>& values, ExtractionBudget& budget) {
    if (values.size() > 4096)
        throw ExtractionError("YOSYS_PARAMETER_BUDGET", "RTLIL parameter count exceeds the Provider budget");
    std::map<std::string, const RTLIL::Const*> sorted;
    for (const auto& entry : values) sorted.emplace(Canonical(entry.first), &entry.second);
    Array result;
    for (const auto& entry : sorted) {
        budget.Spend(static_cast<std::size_t>(entry.second->size()) + 1);
        auto item = Identity(entry.first);
        const auto& value = *entry.second;
        std::string spelling;
        if ((value.flags & RTLIL::CONST_FLAG_STRING) != 0) {
            spelling = value.decode_string();
            // Same disambiguation as the Yosys JSON backend: string constants
            // made only of binary digits must remain distinguishable from bits.
            int state = 0;
            for (char ch : spelling) {
                if (state == 0) {
                    if (ch == '0' || ch == '1' || ch == 'x' || ch == 'z') continue;
                    state = ch == ' ' ? 1 : 2;
                } else if (state == 1 && ch != ' ') state = 2;
            }
            if (state < 2) spelling += " ";
        } else {
            if (value.empty() || value.size() > MaxWidth)
                throw ExtractionError("YOSYS_PARAMETER_BUDGET", "RTLIL parameter width exceeds the Provider budget");
            spelling = std::to_string(value.size()) + "'b";
            for (int index = value.size() - 1; index >= 0; --index) spelling += StateCharacter(value[index]);
        }
        if (spelling.empty() || spelling.size() > 65536)
            throw ExtractionError("YOSYS_PARAMETER_BUDGET", "RTLIL parameter spelling exceeds the Provider budget");
        item.emplace("value", std::move(spelling));
        result.emplace_back(std::move(item));
    }
    return result;
}

struct BitName {
    // The map key in wires_ owns this spelling. Keeping one view per bit
    // prevents long canonical identifiers from being copied width times.
    std::string_view m_name;
    std::int64_t m_index;
    bool m_isVector;
};

// Both fanout connections and segmented aliases can repeat a long identity
// many times. Charge their combined expanded DTO before constructing each
// record/group; work visits alone cannot bound that text amplification. Other
// module fields still pass Catalog's complete-module validation before publish.
class ExpandedOutputBudget {
public:
    void Connection(const std::string& cellId, const std::string& pinId) {
        alias_ = false;
        if (connectionCount_++) Reserve(0, 0, 1); // connections array separator.
        ObjectFields({"cellId", "pinId", "signal"});
        String(cellId); String(pinId);
    }
    void Alias(const std::string& name) {
        alias_ = true;
        if (aliasCount_++) Reserve(0, 0, 1); // assigns array separator.
        ObjectFields({"canonicalId", "displayName", "escaped", "lhs", "rhs"});
        NamedIdentity(name);
    }
    void Null() { Reserve(1, 0, 4); }
    void Reference(const std::string& name, bool vector, std::int64_t left = 0, std::int64_t right = 0) {
        ObjectFields({"canonicalId", "displayName", "escaped", "kind", "signalSpan"});
        NamedIdentity(name); String("reference");
        if (vector) {
            ObjectFields({"signalId", "left", "right"}); String(name);
            Reserve(1, 0, std::to_string(left).size()); Reserve(1, 0, std::to_string(right).size());
        } else Reserve(1, 0, 4); // null
    }
    void Constant(std::size_t width) {
        ObjectFields({"kind", "bits"}); String("constant"); Reserve(1, width, width + 2);
    }
    void Concat(std::size_t count) {
        ObjectFields({"kind", "items"}); String("concat"); Reserve(1, 0, 2 + (count ? count - 1 : 0));
    }
private:
    // Exact costs of both arrays and their contents, not a smaller private
    // limit. If this subset exceeds a limit, full Module Dump must too.
    std::size_t values_ = 2, text_ = 0, bytes_ = 4, connectionCount_ = 0, aliasCount_ = 0;
    bool alias_ = false;
    [[noreturn]] void Fail() const {
        throw ExtractionError("YOSYS_EXTRACTION_BUDGET", alias_ ? "Expanded alias output exceeds JSON budgets" :
            "Expanded connection output exceeds JSON budgets");
    }
    void Reserve(std::size_t values, std::size_t text, std::size_t bytes) {
        if (values > Json::MaxValues - values_ || text > Json::MaxText - text_ || bytes > Json::MaxBytes - bytes_) Fail();
        values_ += values; text_ += text; bytes_ += bytes;
    }
    void String(const std::string& value) {
        const auto text = Json::TextLength(value); if (text > 65536) Fail();
        Reserve(1, text, QuotedBytes(value));
    }
    void NamedIdentity(const std::string& name) {
        String(name);
        const bool escaped = !IsOrdinary(name);
        const auto displayText = Json::TextLength(name) + (escaped ? 2 : 0);
        if (displayText > 65536) Fail();
        Reserve(1, displayText, QuotedBytes(name) + (escaped ? 3 : 0));
        Reserve(1, 0, escaped ? 4 : 5);
    }
    void ObjectFields(std::initializer_list<std::string_view> keys) {
        std::size_t text = 0, bytes = 2 + keys.size() + (keys.size() ? keys.size() - 1 : 0);
        for (const auto key : keys) { text += key.size(); bytes += QuotedBytes(key); }
        Reserve(1, text, bytes);
    }
    static std::size_t QuotedBytes(std::string_view value) {
        std::size_t bytes = 2;
        for (const unsigned char ch : value) bytes += ch < 32 ? 6 : ch == '"' || ch == '\\' ? 2 : 1;
        return bytes;
    }
};

class ModuleExtractor {
public:
    ModuleExtractor(RTLIL::Module* module, CellTypes& cellTypes, ExtractionBudget& budget)
        : module_(module), cellTypes_(cellTypes), budget_(budget) {
        // Validate sizes before SigMap builds its alias index. An oversized
        // input must not allocate an unbounded intermediate before rejection.
        for (auto wire : module_->wires()) {
            Range(wire);
            budget_.Spend(static_cast<std::size_t>(wire->width) + 1);
            wires_.emplace(Canonical(wire->name), wire);
        }
        auto preflight = [&](const RTLIL::SigSpec& signal) {
            if (signal.size() > MaxWidth)
                throw ExtractionError("YOSYS_VECTOR_BUDGET", "RTLIL connection width exceeds the Provider budget");
            budget_.Spend(static_cast<std::size_t>(signal.size()) + 1);
        };
        for (const auto& connection : module_->connections()) { preflight(connection.first); preflight(connection.second); }
        for (auto cell : module_->cells()) for (const auto& connection : cell->connections()) preflight(connection.second);
        sigmap_.set(module_);
        // Selection is independent of pointer, dictionary and statement order.
        using WireEntry = std::map<std::string, RTLIL::Wire*>::value_type;
        std::vector<const WireEntry*> preferred;
        for (const auto& entry : wires_) preferred.push_back(&entry);
        auto priority = [](const RTLIL::Wire* wire) {
            return wire->port_id ? 0 : wire->name.str().front() == '$' ? 2 : 1;
        };
        std::sort(preferred.begin(), preferred.end(), [&](const auto* left, const auto* right) {
            const auto leftPriority = priority(left->second), rightPriority = priority(right->second);
            return leftPriority == rightPriority ? left->first < right->first : leftPriority < rightPriority;
        });
        for (const auto* entryPointer : preferred) {
            const auto& entry = *entryPointer;
            auto wire = entry.second;
            auto range = Range(wire);
            for (int offset = 0; offset < wire->width; ++offset) {
                auto bit = sigmap_(RTLIL::SigBit(wire, offset));
                if (bit.wire != nullptr) {
                    auto index = range.IsNull() ? 0 : range.At("lsb").AsInt() + (wire->upto ? -offset : offset);
                    bitNames_.emplace(bit, BitName{entry.first, index, !range.IsNull()});
                }
            }
        }
    }

    Json Extract() {
        auto result = Identity(Canonical(module_->name));
        Array ports, nets, cells, connections, assigns;
        for (const auto& entry : wires_) {
            auto wire = entry.second;
            auto range = Range(wire);
            auto net = Identity(entry.first);
            net.emplace("range", range);
            net.emplace("signalSpan", Span(entry.first, range));
            net.emplace("declaredKind", wire->port_id ? "port" : "wire");
            nets.emplace_back(net);
            if (wire->port_id) {
                net.erase("declaredKind");
                net.emplace("direction", Direction(wire));
                ports.emplace_back(std::move(net));
            }
        }
        std::map<std::string, RTLIL::Cell*> sortedCells;
        for (auto cell : module_->cells()) sortedCells.emplace(Canonical(cell->name), cell);
        for (const auto& entry : sortedCells) {
            budget_.Spend();
            auto cell = entry.second;
            auto target = module_->design->module(cell->type);
            auto item = Identity(entry.first);
            item.emplace("type", Canonical(cell->type));
            item.emplace("isHinst", target != nullptr);
            item.emplace("moduleName", target ? Json(Canonical(target->name)) : Json(nullptr));
            item.emplace("parameterBinding", Parameters(cell->parameters, budget_));
            item.emplace("blackbox", target && target->get_blackbox_attribute());
            std::map<std::string, RTLIL::IdString> pinIds;
            for (const auto& connection : cell->connections()) pinIds.emplace(Canonical(connection.first), connection.first);
            if (target) for (auto pin : target->ports) pinIds.emplace(Canonical(pin), pin);
            Array pins;
            for (const auto& pinEntry : pinIds) {
                budget_.Spend();
                outputBudget_.Connection(entry.first, pinEntry.first);
                auto pinId = pinEntry.second;
                auto formal = target ? target->wire(pinId) : nullptr;
                auto pin = Identity(pinEntry.first);
                std::string direction = "unknown";
                if (formal) direction = Direction(formal);
                else if (cellTypes_.cell_known(cell->type)) {
                    bool input = cellTypes_.cell_input(cell->type, pinId), output = cellTypes_.cell_output(cell->type, pinId);
                    direction = input ? (output ? "inout" : "input") : (output ? "output" : "unknown");
                }
                auto found = cell->connections().find(pinId);
                RTLIL::SigSpec signal = found == cell->connections().end() ? RTLIL::SigSpec() : found->second;
                Json range = nullptr;
                if (formal) range = Range(formal);
                else if (signal.size() > 1) range = Object{{"msb", signal.size() - 1}, {"lsb", 0}};
                pin.emplace("direction", direction);
                pin.emplace("range", range);
                pins.emplace_back(std::move(pin));
                auto connection = Object{{"cellId", entry.first}, {"pinId", pinEntry.first}};
                connection.emplace("signal", Signal(signal));
                connections.emplace_back(std::move(connection));
            }
            item.emplace("pins", std::move(pins));
            cells.emplace_back(std::move(item));
        }
        for (const auto& entry : wires_) {
            auto range = Range(entry.second);
            const RTLIL::SigSpec source(entry.second);
            budget_.Spend(static_cast<std::size_t>(source.size()) + 1);
            const auto mapped = sigmap_(source);
            const auto indexAt = [&](int offset) -> std::int64_t {
                return range.IsNull() ? 0 : range.At("lsb").AsInt() + (entry.second->upto ? -offset : offset);
            };
            int start = -1;
            for (int offset = 0; offset <= mapped.size(); ++offset) {
                bool changed = offset < mapped.size();
                if (changed && mapped[offset].wire != nullptr) {
                    const auto canonical = bitNames_.find(mapped[offset]);
                    if (canonical == bitNames_.end())
                        throw ExtractionError("YOSYS_UNNAMED_SIGNAL", "RTLIL signal has no retained wire declaration");
                    // Both views refer to this immutable wires_ map's stable
                    // key storage; owner-pointer equality avoids copying or
                    // rescanning a long canonical name for every signal bit.
                    changed = canonical->second.m_name.data() != entry.first.data() || canonical->second.m_index != indexAt(offset);
                }
                if (changed && start < 0) start = offset;
                if (!changed && start >= 0) {
                    // Retain every declaration, but emit only contiguous
                    // non-identity lanes. A mixed full-wire x=x segment would
                    // otherwise create an artificial driver and alias cycle.
                    const auto aliasName = "$alias$" + std::to_string(assigns.size());
                    outputBudget_.Alias(aliasName);
                    outputBudget_.Reference(entry.first, !range.IsNull(), indexAt(offset - 1), indexAt(start));
                    const auto selected = range.IsNull() ? Json(nullptr) : Json(Object{{"signalId", entry.first},
                        {"left", indexAt(offset - 1)}, {"right", indexAt(start)}});
                    auto item = Identity(aliasName);
                    item.emplace("lhs", Reference(entry.first, selected));
                    item.emplace("rhs", Signal(source.extract(start, offset - start)));
                    assigns.emplace_back(std::move(item));
                    start = -1;
                }
            }
        }
        result.emplace("designId", "yosys-design");
        result.emplace("sourceRevision", 1);
        result.emplace("occurrencePath", Array{});
        result.emplace("parameterBinding", Parameters(module_->parameter_default_values, budget_));
        result.emplace("ports", std::move(ports));
        result.emplace("nets", std::move(nets));
        result.emplace("cells", std::move(cells));
        result.emplace("connections", std::move(connections));
        result.emplace("assigns", std::move(assigns));
        result.emplace("diagnostics", Array{});
        return result;
    }

private:
    Json Signal(const RTLIL::SigSpec& source) {
        if (source.empty()) { outputBudget_.Null(); return nullptr; }
        if (source.size() > MaxWidth)
            throw ExtractionError("YOSYS_VECTOR_BUDGET", "RTLIL connection width exceeds the Provider budget");
        budget_.Spend(static_cast<std::size_t>(source.size()) + 1);
        auto signal = sigmap_(source);
        Array groups;
        for (int position = signal.size() - 1; position >= 0;) {
            if (groups.size() >= 4096)
                throw ExtractionError("YOSYS_CONCAT_BUDGET", "RTLIL concatenation exceeds the Provider budget");
            auto bit = signal[position];
            if (bit.wire == nullptr) {
                std::string bits;
                do { bits += StateCharacter(signal[position].data); --position; }
                while (position >= 0 && signal[position].wire == nullptr);
                outputBudget_.Constant(bits.size());
                groups.emplace_back(Object{{"kind", "constant"}, {"bits", std::move(bits)}});
                continue;
            }
            auto first = bitNames_.find(bit);
            if (first == bitNames_.end())
                throw ExtractionError("YOSYS_UNNAMED_SIGNAL", "RTLIL signal has no retained wire declaration");
            auto left = first->second.m_index, right = left;
            int step = 0;
            --position;
            while (position >= 0 && signal[position].wire != nullptr) {
                auto next = bitNames_.find(signal[position]);
                // A shared owner pointer is both canonical identity and an
                // O(1) comparison, even for a 64 KiB identifier on a wide bus.
                if (next == bitNames_.end() || next->second.m_name.data() != first->second.m_name.data()) break;
                auto delta = next->second.m_index - right;
                if ((delta != 1 && delta != -1) || (step != 0 && delta != step)) break;
                step = static_cast<int>(delta);
                right = next->second.m_index;
                --position;
            }
            const auto name = std::string(first->second.m_name);
            outputBudget_.Reference(name, first->second.m_isVector, left, right);
            Json selected = first->second.m_isVector ? Json(Object{{"signalId", name}, {"left", left}, {"right", right}}) : Json(nullptr);
            groups.emplace_back(Reference(name, selected));
        }
        if (groups.size() == 1) return std::move(groups.front());
        if (groups.size() > 4096)
            throw ExtractionError("YOSYS_CONCAT_BUDGET", "RTLIL concatenation exceeds the Provider budget");
        outputBudget_.Concat(groups.size());
        Object concat{{"kind", "concat"}};
        concat.emplace("items", std::move(groups));
        return concat;
    }

    RTLIL::Module* module_;
    CellTypes& cellTypes_;
    ExtractionBudget& budget_;
    SigMap sigmap_;
    std::map<std::string, RTLIL::Wire*> wires_;
    std::map<RTLIL::SigBit, BitName> bitNames_;
    ExpandedOutputBudget outputBudget_;
};

} // namespace

Snapshot ExtractYosysDesign(Yosys::RTLIL::Design* design, const std::string& sourcePass) {
    if (design == nullptr || design->modules().begin() == design->modules().end())
        throw ExtractionError("YOSYS_DESIGN_EMPTY", "Read a design before starting the Provider");
    auto top = design->top_module();
    if (top == nullptr)
        throw ExtractionError("YOSYS_HIERARCHY_REQUIRED", "Run hierarchy -top before publishing a snapshot");
    if (sourcePass.empty() || sourcePass.size() > 256)
        throw ExtractionError("YOSYS_SOURCE_PASS_INVALID", "Source-pass metadata must contain 1 to 256 bytes");
    ExtractionBudget budget;
    Snapshot snapshot;
    snapshot.m_designId = "yosys-design";
    snapshot.m_topModules = {Canonical(top->name)};
    snapshot.m_sourcePass = sourcePass;
    snapshot.m_updatedAt = UtcNow();
    std::map<std::string, RTLIL::Module*> modules;
    for (auto module : design->modules()) {
        budget.Spend();
        if (modules.size() >= 100000 || module->wires().size() > 100000 || module->cells().size() > 100000)
            throw ExtractionError("YOSYS_OBJECT_BUDGET", "RTLIL module object count exceeds the Provider budget");
        // CellTypes indexes every formal port before individual modules are
        // extracted. Bound that allocation before constructing its index.
        budget.Spend(module->ports.size());
        if (!module->processes.empty())
            throw ExtractionError("YOSYS_PROCESSES_UNSUPPORTED", "Run proc before publishing; the live design was not modified");
        if (!module->memories.empty())
            throw ExtractionError("YOSYS_MEMORIES_UNSUPPORTED", "Run memory_collect before publishing; the live design was not modified");
        modules.emplace(Canonical(module->name), module);
    }
    CellTypes cellTypes(design);
    for (const auto& entry : modules) {
        auto module = entry.second;
        snapshot.m_modules.emplace(entry.first, ModuleExtractor(module, cellTypes, budget).Extract());
    }
    return snapshot;
}

} // namespace ngb
