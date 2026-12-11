#include "SnapshotExtension.hpp"
#include "Provider.hpp"
#include <algorithm>
#include <iostream>
#include <set>

using namespace ngb;
namespace {
void Require(bool condition, const char* message) { if (!condition) throw std::runtime_error(message); }
Json Identity(const std::string& id) { return Json::Object{{"canonicalId", id}, {"displayName", id}, {"escaped", false}}; }
Json Signal(const std::string& id) { auto value = Identity(id); value["kind"] = "reference"; value["signalSpan"] = nullptr; return value; }
void AddCell(Json& module, const std::string& id, const std::string& input, const std::string& output, const std::string& type = "BUF") {
    auto cell = Identity(id); cell["type"] = type; cell["isHinst"] = false; cell["moduleName"] = nullptr; cell["parameterBinding"] = Json::Array{};
    Json::Array pins;
    for (const auto& name : {"A", "Y"}) { auto pin = Identity(name); pin["direction"] = std::string(name) == "A" ? "input" : "output"; pin["range"] = nullptr; pins.push_back(pin); }
    cell["pins"] = pins; module.At("cells").AsArray().push_back(cell);
    module.At("connections").AsArray().emplace_back(Json::Object{{"cellId", id}, {"pinId", "A"}, {"signal", Signal(input)}});
    module.At("connections").AsArray().emplace_back(Json::Object{{"cellId", id}, {"pinId", "Y"}, {"signal", Signal(output)}});
}
Snapshot Fixture(bool after) {
    Snapshot snapshot; snapshot.m_topModules = {"top"}; snapshot.m_sourcePass = after ? "opt" : "proc";
    auto module = Identity("top"); module["designId"] = "yosys-design"; module["sourceRevision"] = 1; module["occurrencePath"] = Json::Array{};
    for (const auto& name : {"ports", "nets", "cells", "connections", "assigns", "diagnostics", "parameterBinding"}) module[name] = Json::Array{};
    for (const auto& id : {"a", "b", "k", "r", "w", "removed_net", "added_net", "region"}) {
        auto net = Identity(id); net["range"] = nullptr; net["signalSpan"] = nullptr; net["declaredKind"] = "wire"; module.At("nets").AsArray().push_back(net);
    }
    AddCell(module, "keep", "a", "k"); AddCell(module, "replace", "a", "r", after ? "NOT" : "BUF"); AddCell(module, "rewire", after ? "b" : "a", "w");
    if (after) {
        AddCell(module, "added", "b", "added_net"); AddCell(module, "new_region_0", "a", "region"); AddCell(module, "new_region_1", "a", "region");
    } else { AddCell(module, "removed", "a", "removed_net"); AddCell(module, "old_region", "a", "region"); }
    snapshot.m_modules["top"] = module; return snapshot;
}
Json Scope(std::int64_t revision) { return Json::Object{{"designId", "yosys-design"}, {"sourceRevision", revision}, {"moduleName", "top"}, {"rootModuleName", "top"}, {"occurrencePath", Json::Array{}}}; }
Json Map(SnapshotCatalog& catalog, RequestCancelToken token = std::make_shared<std::atomic<bool>>(false)) {
    return DispatchSnapshotExtension(catalog, "design.getRevisionMapping", Json::Object{{"from", Scope(1)}, {"to", Scope(2)}}, token);
}
void MappingTests() {
    SnapshotCatalog catalog; catalog.Publish(Fixture(false)); catalog.Publish(Fixture(true));
    const auto mapping = Map(catalog).At("mapping");
    std::set<std::string> changes, before, after;
    bool region = false;
    for (const auto& group : mapping.At("groups").AsArray()) {
        if (group.Contains("change")) changes.insert(group.At("change").AsString());
        for (const auto& ref : group.At("from").AsArray()) Require(before.insert(ref.At("canonicalId").AsString()).second, "No overlapping old mapping refs");
        for (const auto& ref : group.At("to").AsArray()) Require(after.insert(ref.At("canonicalId").AsString()).second, "No overlapping new mapping refs");
        if (group.Contains("change") && group.At("change").AsString() == "restructured") region = group.At("from").AsArray().size() == 1 && group.At("to").AsArray().size() == 2;
    }
    Require(changes == std::set<std::string>{"added", "removed", "replaced", "rewired", "restructured"}, "Five structural change classes");
    Require(before.size() == 5 && after.size() == 6 && region, "Complete N:M groups without Cartesian duplicates");
    auto reversedBefore = Fixture(false), reversedAfter = Fixture(true);
    for (auto* snapshot : {&reversedBefore, &reversedAfter}) for (const auto* key : {"cells", "connections", "nets"}) std::reverse(snapshot->m_modules.at("top").At(key).AsArray().begin(), snapshot->m_modules.at("top").At(key).AsArray().end());
    SnapshotCatalog reversed; reversed.Publish(std::move(reversedBefore)); reversed.Publish(std::move(reversedAfter));
    Require(mapping == Map(reversed).At("mapping"), "Deterministic mapping under input permutations");
    auto token = std::make_shared<std::atomic<bool>>(true);
    try { Map(catalog, token); Require(false, "Must cancel"); } catch (const ProviderError& error) { Require(error.m_code == "CANCELLED", "Mapping cancellation"); }
    auto invalid = Json::Object{{"from", Scope(1)}, {"to", Scope(2)}}; invalid.at("to")["moduleName"] = "missing";
    try { DispatchSnapshotExtension(catalog, "design.getRevisionMapping", invalid, {}); Require(false, "Unknown module must fail"); } catch (const ProviderError& error) { Require(error.m_code == "OBJECT_NOT_FOUND", "Mapping scope isolation"); }
}
void CatalogueTests() {
    SnapshotCatalog catalog(3); catalog.Publish(Fixture(false)); catalog.Publish(Fixture(true));
    Json params = Json::Object{{"designId", "yosys-design"}, {"limit", 1}, {"cursor", nullptr}};
    auto page = DispatchSnapshotExtension(catalog, "design.listRevisions", params, {});
    Require(page.At("truncated").AsBool() && page.At("snapshots").AsArray().size() == 1, "Catalogue page");
    Require(page.At("snapshots").AsArray().front().At("info").At("sourceRevision").AsInt() == 1, "Real historical metadata");
    params["cursor"] = page.At("nextCursor");
    auto second = DispatchSnapshotExtension(catalog, "design.listRevisions", params, {});
    Require(!second.At("truncated").AsBool() && second.At("snapshots").AsArray().front().At("sourcePass").AsString() == "opt", "Catalogue continuation source pass");
    catalog.Publish(Fixture(true));
    try { DispatchSnapshotExtension(catalog, "design.listRevisions", params, {}); Require(false, "Stale generation must fail"); } catch (const ProviderError& error) { Require(error.m_code == "STALE_REVISION", "Generation-bound cursor"); }
    catalog.Publish(Fixture(true));
    try { Map(catalog); Require(false, "Evicted mapping source must fail"); } catch (const ProviderError& error) { Require(error.m_code == "STALE_REVISION", "Mapping retention loss"); }
    params["cursor"] = nullptr; params["designId"] = "other";
    try { DispatchSnapshotExtension(catalog, "design.listRevisions", params, {}); Require(false, "Cross design must fail"); } catch (const ProviderError& error) { Require(error.m_code == "OBJECT_NOT_FOUND", "Catalogue design isolation"); }
}
void WideLongIdentityTest() {
    auto before = Fixture(false), after = Fixture(false);
    const std::string longNet(16384, 'n'), longCell(16384, 'u');
    for (auto* snapshot : {&before, &after}) {
        auto& module = snapshot->m_modules.at("top");
        module["cells"] = Json::Array{}; module["connections"] = Json::Array{}; module["nets"] = Json::Array{};
        for (const auto& id : {std::string("a"), longNet}) {
            auto net = Identity(id); net["range"] = id == longNet ? Json(Json::Object{{"msb", 32767}, {"lsb", 0}}) : Json(nullptr);
            net["signalSpan"] = nullptr; net["declaredKind"] = "wire"; module.At("nets").AsArray().push_back(net);
        }
        AddCell(module, longCell, "a", longNet);
    }
    auto& oldModule = before.m_modules.at("top"); auto& newModule = after.m_modules.at("top");
    // Force unmatched-name structural evidence rather than same-name pairing.
    oldModule.At("cells").AsArray().front()["canonicalId"] = "old"; oldModule.At("cells").AsArray().front()["displayName"] = "old";
    for (auto& connection : oldModule.At("connections").AsArray()) connection["cellId"] = "old";
    newModule.At("cells").AsArray().push_back(newModule.At("cells").AsArray().front());
    newModule.At("cells").AsArray().back()["canonicalId"] = "second"; newModule.At("cells").AsArray().back()["displayName"] = "second";
    Json::Array extra;
    for (const auto& connection : newModule.At("connections").AsArray()) { auto copy = connection; copy["cellId"] = "second"; extra.push_back(copy); }
    for (auto& connection : extra) newModule.At("connections").AsArray().push_back(std::move(connection));
    SnapshotCatalog catalog; catalog.Publish(std::move(before)); catalog.Publish(std::move(after));
    const auto result = Map(catalog).At("mapping").At("groups");
    Require(result.AsArray().size() == 1 && result.AsArray().front().At("to").AsArray().size() == 2, "Wide long identities retain bounded symbolic bit evidence");
}
void RetainedNameRegionTest() {
    auto before = Fixture(false), after = Fixture(false);
    for (auto* snapshot : {&before, &after}) {
        auto& module = snapshot->m_modules.at("top"); module["cells"] = Json::Array{}; module["connections"] = Json::Array{};
        for (auto& net : module.At("nets").AsArray()) if (net.At("canonicalId").AsString() == "region") net["range"] = Json::Object{{"msb", 1}, {"lsb", 0}};
    }
    auto& oldModule = before.m_modules.at("top"); auto& newModule = after.m_modules.at("top");
    AddCell(oldModule, "A", "a", "region"); AddCell(oldModule, "B", "a", "region"); AddCell(newModule, "A", "a", "region");
    for (auto& connection : oldModule.At("connections").AsArray()) if (connection.At("pinId").AsString() == "Y") {
        const auto bit = connection.At("cellId").AsString() == "A" ? 0 : 1;
        connection.At("signal")["signalSpan"] = Json::Object{{"signalId", "region"}, {"left", bit}, {"right", bit}};
    }
    SnapshotCatalog catalog; catalog.Publish(before); catalog.Publish(after);
    const auto groups = Map(catalog).At("mapping").At("groups").AsArray();
    Require(groups.size() == 1 && groups.front().At("from").AsArray().size() == 2 && groups.front().At("to").AsArray().size() == 1 && groups.front().At("change").AsString() == "restructured", "Retained canonical name participates in 2:1 region");
}
void SharedOutputScaleTest() {
    auto before = Fixture(false), after = Fixture(false);
    for (auto* snapshot : {&before, &after}) { snapshot->m_modules.at("top")["cells"] = Json::Array{}; snapshot->m_modules.at("top")["connections"] = Json::Array{}; }
    for (unsigned index = 0; index < 1100; ++index) {
        AddCell(before.m_modules.at("top"), "old_" + std::to_string(index), "a", "region");
        AddCell(after.m_modules.at("top"), "new_" + std::to_string(index), "a", "region");
    }
    SnapshotCatalog catalog; catalog.Publish(std::move(before)); catalog.Publish(std::move(after));
    const auto groups = Map(catalog).At("mapping").At("groups").AsArray();
    Require(groups.size() == 1 && groups.front().At("from").AsArray().size() == 1100 && groups.front().At("to").AsArray().size() == 1100, "Large N:M component does not enumerate Cartesian pairs");
}
void ResponseExpansionBudgetTest() {
    auto fixture = Fixture(false); auto& module = fixture.m_modules.at("top");
    const std::string occurrence(8192, 'h');
    AddCell(module, occurrence, "a", "region", "top");
    auto& recursive = module.At("cells").AsArray().back(); recursive["isHinst"] = true; recursive["moduleName"] = "top";
    for (unsigned index = 0; index < 40; ++index) AddCell(module, "extra_" + std::to_string(index), "a", "k");
    SnapshotCatalog catalog; catalog.Publish(fixture); catalog.Publish(fixture);
    auto from = Scope(1), to = Scope(2); Json::Array path;
    for (unsigned index = 0; index < 32; ++index) path.emplace_back(occurrence);
    from["occurrencePath"] = path; to["occurrencePath"] = path;
    try { DispatchSnapshotExtension(catalog, "design.getRevisionMapping", Json::Object{{"from", from}, {"to", to}}, {}); Require(false, "Expanded occurrence paths must be budgeted before allocation"); }
    catch (const ProviderError& error) { Require(error.m_code == "BUDGET_EXCEEDED", "Expanded response has typed budget error"); }
}
void CompositionAndDiagnosticsTest() {
    SnapshotCatalog catalog; catalog.Publish(Fixture(false)); catalog.Publish(Fixture(true));
    const auto request = [](const std::string& method, Json params) { return Json(Json::Object{{"jsonrpc", "2.0"}, {"id", "snapshot-rpc"}, {"method", method}, {"params", params}}); };
    Provider core(catalog);
    Require(core.Handle(request("design.listRevisions", Json::Object{{"designId", "yosys-design"}, {"limit", 8}, {"cursor", nullptr}})).At("error").At("code").AsInt() == -32601, "Core alone rejects extension methods");
    const auto coreCapabilities = core.Handle(request("provider.getCapabilities", Json::Object{})).At("result").At("capabilities").AsArray();
    Require(std::none_of(coreCapabilities.begin(), coreCapabilities.end(), [](const Json& value) { return value.AsString() == "revisionSnapshots"; }), "Core does not advertise an absent extension");
    Provider provider(catalog, [&](const std::string& method, const Json& params, const RequestCancelToken& token) { return DispatchSnapshotExtension(catalog, method, params, token); });
    const auto capabilities = provider.Handle(request("provider.getCapabilities", Json::Object{})).At("result").At("capabilities").AsArray();
    Require(std::any_of(capabilities.begin(), capabilities.end(), [](const Json& value) { return value.AsString() == "revisionSnapshots"; }), "Explicit injection advertises snapshots");
    Json diagnostic;
    std::exception_ptr captured;
    provider.SetDiagnosticSink([&](const Json& record, std::exception_ptr error) { diagnostic = record; captured = error; });
    auto from = Scope(99);
    const auto response = provider.Handle(request("design.getRevisionMapping", Json::Object{{"from", from}, {"to", Scope(2)}}));
    Require(response.At("error").At("data").At("code").AsString() == "STALE_REVISION" && captured, "Extension failure retains original exception");
    const auto& details = diagnostic.At("details");
    Require(details.At("fromRevision").AsInt() == 99 && details.At("toRevision").AsInt() == 2 && !details.Contains("currentRevision"), "Extension diagnostic carries requested scopes only");
    Require(catalog.CurrentRevision() == 2, "Failure preserves published snapshots");
}
void CatalogueExpansionBudgetTest() {
    auto fixture = Fixture(false); auto empty = fixture.m_modules.at("top");
    for (const auto* key : {"ports", "nets", "cells", "connections", "assigns"}) empty[key] = Json::Array{};
    fixture.m_topModules.clear(); fixture.m_modules.clear();
    for (unsigned index = 0; index < 64; ++index) {
        const auto id = std::string(8192, 't') + std::to_string(index);
        fixture.m_topModules.push_back(id); auto module = empty; module["canonicalId"] = id; module["displayName"] = id; fixture.m_modules[id] = std::move(module);
    }
    SnapshotCatalog catalog(18, 256 * 1024 * 1024);
    for (unsigned index = 0; index < 18; ++index) catalog.Publish(fixture);
    const auto page = DispatchSnapshotExtension(catalog, "design.listRevisions", Json::Object{{"designId", "yosys-design"}, {"limit", 128}, {"cursor", nullptr}}, {});
    Require(page.At("truncated").AsBool() && !page.At("nextCursor").IsNull() && page.At("snapshots").AsArray().size() < catalog.List().size(), "Catalogue preflights aggregate historical metadata and returns a smaller legal page");
    (void)page.Dump();
}
} // namespace
int main() {
    try { MappingTests(); CatalogueTests(); WideLongIdentityTest(); RetainedNameRegionTest(); SharedOutputScaleTest(); ResponseExpansionBudgetTest(); CompositionAndDiagnosticsTest(); CatalogueExpansionBudgetTest(); std::cout << "SnapshotTests passed\n"; return 0; }
    catch (const std::exception& error) { std::cerr << "SnapshotTests failed: " << error.what() << '\n'; return 1; }
}
