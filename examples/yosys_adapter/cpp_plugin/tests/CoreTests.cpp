#include "Provider.hpp"
#include "CancellationDeadline.hpp"
#include "SubgraphTracer.hpp"
#include <chrono>
#include <future>
#include <iostream>
#include <thread>

using namespace ngb;
namespace {
void Require(bool condition, const char* message) { if (!condition) throw std::runtime_error(message); }
template<class Function> void Rejects(Function function) {
    bool rejected = false; try { function(); } catch (const std::exception&) { rejected = true; }
    Require(rejected, "Expected rejection");
}
Json Identity(const std::string& id) { return Json::Object{{"canonicalId", id}, {"displayName", id}, {"escaped", false}}; }
Json Signal(const std::string& id) {
    auto signal = Identity(id); signal["kind"] = "reference"; signal["signalSpan"] = nullptr; return signal;
}
Json Cell(const std::string& id, const std::string& type = "BUF", bool hierarchy = false) {
    auto cell = Identity(id); cell["type"] = type; cell["isHinst"] = hierarchy; cell["moduleName"] = hierarchy ? Json(type) : Json(nullptr);
    cell["parameterBinding"] = Json::Array{};
    auto input = Identity("A"), output = Identity("Y");
    input["direction"] = "input"; input["range"] = nullptr;
    output["direction"] = "output"; output["range"] = nullptr;
    cell["pins"] = Json::Array{input, output}; return cell;
}
Snapshot Fixture(std::size_t count = 3) {
    Snapshot snapshot;
    snapshot.m_topModules = {"top"}; snapshot.m_sourcePass = "unit";
    auto module = Identity("top"); module["designId"] = snapshot.m_designId; module["sourceRevision"] = 1; module["occurrencePath"] = Json::Array{};
    module["parameterBinding"] = Json::Array{}; module["ports"] = Json::Array{}; module["diagnostics"] = Json::Array{}; module["assigns"] = Json::Array{};
    Json::Array nets, cells, connections;
    for (std::size_t i = 0; i <= count; ++i) {
        auto net = Identity("n" + std::to_string(i)); net["range"] = nullptr; net["signalSpan"] = nullptr; net["declaredKind"] = "wire"; nets.push_back(net);
    }
    for (std::size_t i = 0; i < count; ++i) {
        const auto id = "u" + std::to_string(i); cells.push_back(Cell(id));
        connections.emplace_back(Json::Object{{"cellId", id}, {"pinId", "A"}, {"signal", Signal("n" + std::to_string(i))}});
        connections.emplace_back(Json::Object{{"cellId", id}, {"pinId", "Y"}, {"signal", Signal("n" + std::to_string(i + 1))}});
    }
    module["nets"] = nets; module["cells"] = cells; module["connections"] = connections; snapshot.m_modules["top"] = module; return snapshot;
}
Json Scope() { return Json::Object{{"designId", "yosys-design"}, {"revision", 1}, {"moduleName", "top"}, {"occurrencePath", Json::Array{}}}; }
Json Object(const std::string& id, const std::string& kind = "cell") {
    auto ref = Identity(id); ref["kind"] = kind; ref["moduleName"] = "top"; ref["occurrencePath"] = Json::Array{}; ref["signalSpan"] = nullptr; return ref;
}
Json Cone(std::string id = "u1", std::int64_t budget = 100) {
    auto params = Scope(); params["queryKind"] = "cone"; params["roots"] = Json::Array{Object(id)};
    params["faninDepth"] = 2; params["fanoutDepth"] = 2; params["maxNodes"] = budget; params["requestId"] = "trace"; params["crossHierarchy"] = false; return params;
}
Json Call(Provider& provider, const std::string& method, Json params = Json::Object{}, Json id = "rpc") {
    return provider.Handle(Json::Object{{"jsonrpc", "2.0"}, {"id", std::move(id)}, {"method", method}, {"params", std::move(params)}});
}
void JsonTests() {
    const auto json = Json::Parse("{\"a\":[null,true,false,-42,1.5,1e2,\"\\uD83D\\uDE00\\n\"]}");
    Require(Json::Parse(json.Dump()) == json, "JSON round trip");
    Require(Json::Parse("1.0").IsInt(), "Mathematical integer");
    for (const auto* input : {"[1,]", "{\"a\":1,\"a\":2}", "{\"__proto__\":1}", "{\"constructor\":1}", "\"\\ud800\"", "01", "1e9999", "9007199254740992", "null x", "[truefalse]"})
        Rejects([&] { Json::Parse(input); });
    Rejects([] { Json::Parse(std::string("\"\xc0\xaf\"")); });
    Rejects([] { Json(std::string(65537, 'x')).Dump(); });
    Rejects([] { Json::Parse(std::string(66, '[') + "0" + std::string(66, ']')); });
    Require(Json::Parse("\"constructor\"").AsString() == "constructor", "Forbidden keys remain legal values");
}
void JsonStringEncodingTests() {
    const char* controls[] = {
        "\\u0000", "\\u0001", "\\u0002", "\\u0003", "\\u0004", "\\u0005", "\\u0006", "\\u0007",
        "\\u0008", "\\u0009", "\\u000a", "\\u000b", "\\u000c", "\\u000d", "\\u000e", "\\u000f",
        "\\u0010", "\\u0011", "\\u0012", "\\u0013", "\\u0014", "\\u0015", "\\u0016", "\\u0017",
        "\\u0018", "\\u0019", "\\u001a", "\\u001b", "\\u001c", "\\u001d", "\\u001e", "\\u001f"
    };
    const std::string unicode = "\xc2\x80\xdf\xbf\xe0\xa0\x80\xef\xbf\xbf\xf0\x90\x80\x80\xf4\x8f\xbf\xbf";
    for (unsigned value = 0; value < 32; ++value) {
        const auto text = std::string("plain/") + unicode + char(value) + "tail\\\"";
        const auto expected = std::string("\"plain/") + unicode + controls[value] + "tail\\\\\\\"\"";
        Require(Json(text).Dump() == expected, "Every control retains the original lowercase u00xx encoding");
        Require(Json::Parse(expected).AsString() == text, "Mixed Unicode/control spans round trip");
    }
    for (const auto& text : {std::string(), std::string("/plain/ASCII~"), std::string("\"\\\""), unicode, std::string(65536, 'a')}) {
        const auto encoded = Json(text).Dump();
        Require(Json::Parse(encoded).AsString() == text, "Empty, edge escapes, Unicode and maximum ASCII strings round trip");
        if (text.size() == 65536) Require(encoded == "\"" + text + "\"", "Long no-escape span is byte-for-byte unchanged");
    }
    std::string supplementary;
    supplementary.reserve(4 * 32768);
    for (unsigned index = 0; index < 32768; ++index) supplementary += "\xf0\x9f\x98\x80";
    Require(Json(supplementary).Dump() == "\"" + supplementary + "\"", "Supplementary Unicode accepts exactly 65536 UTF-16 units");
    Rejects([&] { Json(supplementary + "a").Dump(); });
    for (const auto& invalid : {std::string("\x80"), std::string("\xc0\xaf"), std::string("\xe0\x80\xaf"), std::string("\xf0\x80\x80\xaf"),
             std::string("\xc2"), std::string("\xe1\x80"), std::string("\xed\xa0\x80"), std::string("\xf4\x90\x80\x80"), std::string("\xf5\x80\x80\x80")}) {
        Rejects([&] { Json(invalid).Dump(); });
    }
    Rejects([] { Json(std::string(65537, 'a')).Dump(); });
}
void SharedSnapshotTests() {
    SnapshotCatalog catalog(16);
    auto sample = Fixture();
    sample.m_modules.at("top")["diagnostics"] = Json::Array{Json::Object{{"value", -0.0}}};
    catalog.Publish(sample);
    auto pinned = catalog.Acquire();
    std::weak_ptr<const Snapshot> retired = pinned;
    const auto& original = pinned->m_modules.at("top");
    const auto encoded = original.Dump();
    const auto& plain = sample.m_modules.at("top");
    Require(original == plain && plain == original, "Frozen and owned arrays compare by value");
    auto total = pinned->m_estimatedBytes;
    for (unsigned revision = 2; revision <= 16; ++revision) {
        sample.m_sourcePass = "pass-" + std::to_string(revision);
        catalog.Publish(sample);
        const auto current = catalog.Acquire(revision);
        const auto& module = current->m_modules.at("top");
        Require(current->m_sourcePass == sample.m_sourcePass && module.At("sourceRevision").AsInt() == revision,
            "Each publication keeps its own source and revision");
        for (const auto* key : {"nets", "cells", "connections", "diagnostics"})
            Require(&module.At(key).AsArray() == &original.At(key).AsArray(), "Unchanged payload is shared");
        total += current->m_estimatedBytes;
    }
    Require(catalog.List().size() == 16 && catalog.RetainedBytes() == total && total >= 16 * original.EstimatedBytes(),
        "Every retained revision pays for its full logical payload");

    // Mutate a nested field through a copied snapshot, then keep the mutable
    // reference across another copy to exercise both copy directions.
    auto edited = *catalog.Acquire(16);
    auto& module = edited.m_modules.at("top");
    auto& pin = module.At("cells").AsArray().front().At("pins").AsArray().front();
    const auto independent = module;
    pin["escaped"] = true;
    Require(independent.At("cells") == original.At("cells") && module.At("cells") != original.At("cells"),
        "Editing a copied module detaches and never aliases a subsequent copy");
    auto& nets = sample.m_modules.at("top").At("nets").AsArray();
    std::swap(nets[0], nets[1]);
    module["nets"] = sample.m_modules.at("top").At("nets");
    module["diagnostics"] = Json::Array{Json::Object{{"value", 0.0}}};
    catalog.Publish(edited);
    const auto latest = catalog.Acquire();
    const auto& changed = latest->m_modules.at("top");
    Require(changed.At("sourceRevision").AsInt() == 17 && changed.At("cells") == module.At("cells") &&
        changed.At("nets") == module.At("nets") && !std::signbit(changed.At("diagnostics").AsArray()[0].At("value").AsNumber()),
        "Republished changes include nested flags, permutation and signed zero");
    Require(&changed.At("connections").AsArray() == &original.At("connections").AsArray() &&
        original.Dump() == encoded && catalog.Acquire(16)->m_modules.at("top") == independent,
        "Unchanged fields stay shared and pinned history stays immutable");
    Rejects([&] { (void)catalog.Acquire(1); });
    pinned.reset();
    Require(retired.expired(), "Shared payload owners never pin an evicted snapshot");

    // Equal text can have different allocations. Charge the retained owner,
    // even if a freshly extracted equivalent would have smaller capacity.
    auto large = Fixture();
    auto& cells = large.m_modules.at("top").At("cells").AsArray();
    std::string reserved = "u0";
    reserved.reserve(65536);
    cells.front()["displayName"] = std::move(reserved);
    SnapshotCatalog measured;
    measured.Publish(std::move(large));
    const auto charged = measured.RetainedBytes();
    measured.Publish(Fixture());
    Require(measured.RetainedBytes() == 2 * charged, "Repeated content is charged at the actual owner's capacity");
    SnapshotCatalog tooSmall(16, charged - 1);
    try { tooSmall.Publish(*measured.Acquire()); Require(false, "Reject an oversized shared payload"); }
    catch (const ProviderError& error) {
        Require(error.m_code == "BUDGET_EXCEEDED" && error.m_location == "SnapshotCatalog::Publish",
            "Oversize shared payloads retain the publication diagnostic");
    }
    Require(tooSmall.CurrentRevision() == 0 && tooSmall.RetainedBytes() == 0, "Failed shared publish has no side effects");
}
void CatalogTests() {
    SharedSnapshotTests();
    SnapshotCatalog catalog(2, 1024 * 1024);
    Rejects([&] { (void)catalog.Acquire(); });
    Require(catalog.Publish(Fixture()) == 1, "First revision");
    const auto pinned = catalog.Acquire(1); catalog.Publish(Fixture()); catalog.Publish(Fixture());
    Require(pinned->m_revision == 1 && pinned->m_modules.at("top").At("sourceRevision").AsInt() == 1, "Pinned revision immutable");
    try { catalog.Acquire(1); Require(false, "Must be stale"); } catch (const ProviderError& error) { Require(error.m_code == "STALE_REVISION", "Stale code"); }
    { SnapshotCatalog::WriteGuard guard(catalog); Require(catalog.IsBusy(), "Busy set");
        try { catalog.Acquire(); Require(false, "Must be busy"); } catch (const ProviderError& error) { Require(error.m_code == "PROVIDER_BUSY", "Busy code"); }
    }
    Require(!catalog.IsBusy(), "RAII busy reset");
    const auto old = catalog.CurrentRevision(); auto invalid = Fixture(); invalid.m_modules.clear(); Rejects([&] { catalog.Publish(invalid); }); Require(catalog.CurrentRevision() == old, "Failed publish preserves current revision");
    auto oversized = Fixture(); oversized.m_modules.at("top")["diagnostics"] = Json::Array{std::string(65537, 'x')}; Rejects([&] { catalog.Publish(oversized); }); Require(catalog.CurrentRevision() == old, "Budget failure preserves revision");
    auto wrongDesign = Fixture(); wrongDesign.m_designId = "other"; Rejects([&] { catalog.Publish(wrongDesign); }); Require(catalog.CurrentRevision() == old, "Cross-design publish rejected atomically");
    Require(catalog.Publish(Fixture()) == old + 1, "Failed publications do not consume revision numbers");
    const auto retained = catalog.List();
    Require(retained.size() == 2 && retained.front() == catalog.Acquire(old) && retained.back() == catalog.Acquire(old + 1) &&
        retained.back() == catalog.Acquire(), "FIFO order and historical lookups agree after failures");
    Rejects([&] { (void)catalog.Acquire(old + 2); });
    SnapshotCatalog byBytes(16, 2 * pinned->m_estimatedBytes);
    for (unsigned index = 0; index < 5; ++index) byBytes.Publish(Fixture());
    Require(byBytes.List().size() == 2 && byBytes.Acquire(4)->m_revision == 4 && byBytes.Acquire()->m_revision == 5,
        "Byte-based eviction also preserves contiguous retained revisions");
    Rejects([&] { (void)byBytes.Acquire(3); });
    std::atomic<bool> stop{false};
    auto reader = std::async(std::launch::async, [&] { while (!stop.load()) { auto current = catalog.Acquire(); Require(current->m_modules.at("top").At("sourceRevision").AsInt() == std::int64_t(current->m_revision), "Atomic publication"); } });
    for (unsigned i = 0; i < 50; ++i) catalog.Publish(Fixture());
    stop.store(true); reader.get(); Require(catalog.List().size() == 2, "Bounded retained count");
}
void ProviderTests() {
    SnapshotCatalog catalog; catalog.Publish(Fixture()); Provider provider(catalog);
    std::vector<Json> records; std::exception_ptr captured;
    provider.SetDiagnosticSink([&](const Json& record, std::exception_ptr error) { records.push_back(record); captured = error; });
    Require(Call(provider, "provider.getCapabilities").At("result").At("readOnly").AsBool(), "Read only");
    Require(Call(provider, "design.getInfo").At("result").At("sourceRevision").AsInt() == 1, "Info");
    auto params = Scope(); params["includeLeafCells"] = true;
    Require(Call(provider, "design.getModuleGraph", params).At("result").At("cells").AsArray().size() == 3, "Module");
    params["includeLeafCells"] = false;
    auto summary = Call(provider, "design.getModuleGraph", params).At("result");
    Require(summary.At("cells").AsArray().empty() && summary.At("connections").AsArray().empty(), "Leaf filter has no dangling connections");
    params["revision"] = 99;
    auto stale = Call(provider, "design.getModuleGraph", params);
    Require(stale.At("error").At("data").At("code").AsString() == "STALE_REVISION", "RPC stale");
    Require(records.size() == 1 && captured && records.back().At("details").At("operation").AsString() == "provider.request", "Original exception and operation");
    Require(records.back().At("level").AsString() == "warning", "Stale is warning");
    Require(records.back().At("details").At("documentRevision").AsInt() == 99 && !records.back().At("details").Contains("currentRevision"), "Failure keeps the requested historical revision");
    bool original = false; try { std::rethrow_exception(captured); } catch (const ProviderError& error) { original = error.m_code == "STALE_REVISION"; } Require(original, "Original provider exception preserved");
    provider.SetDiagnosticSink([](const Json&, std::exception_ptr) { throw std::runtime_error("sink failed"); });
    Require(Call(provider, "design.getModuleGraph", params).Contains("error"), "Sink failure does not mask error");
    Require(Call(provider, "evil.method").At("error").At("code").AsInt() == -32601, "Unknown method");
    Require(Call(provider, "design.getInfo", Json::Object{{"unknown", true}}).At("error").At("code").AsInt() == -32602, "Closed params");
    Require(provider.Handle(Json::Array{}).At("error").At("code").AsInt() == -32600, "No batch");
    Require(!Call(provider, "design.cancelRequest", Json::Object{{"requestId", "missing"}}).At("result").At("cancelled").AsBool(), "Unknown cancellation");
    auto timing = Scope(); timing["scope"] = "module"; timing["corner"] = "default"; timing["mode"] = "default";
    Require(Call(provider, "timing.getOverlay", timing).At("result").At("records").AsArray().empty(), "No fabricated timing");
    Require(Call(provider, "events.subscribe", Json::Object{{"designId", "yosys-design"}, {"sinceRevision", 0}}).At("result").At("subscribed").AsBool(), "Subscribe");
    Require(!catalog.IsBusy(), "Queries leave catalog live");
    provider.CancelAll();
    Require(Call(provider, "design.getInfo").At("error").At("data").At("code").AsString() == "CANCELLED", "Stop gate rejects late registration");
}
void HierarchyTests() {
    auto fixture = Fixture(); auto child = fixture.m_modules.at("top"); child["canonicalId"] = "child"; child["displayName"] = "child"; child["cells"] = Json::Array{}; child["connections"] = Json::Array{};
    fixture.m_modules["child"] = child;
    fixture.m_modules.at("top")["cells"].AsArray().push_back(Cell("h0", "child", true));
    fixture.m_modules.at("top")["cells"].AsArray().push_back(Cell("h1", "child", true));
    SnapshotCatalog catalog; catalog.Publish(fixture); Provider provider(catalog);
    auto params = Json::Object{{"designId", "yosys-design"}, {"revision", 1}, {"parentOccurrencePath", Json::Array{}}, {"depth", 2}, {"limit", 1}, {"cursor", nullptr}};
    const auto first = Call(provider, "design.getHierarchy", params).At("result");
    Require(first.At("truncated").AsBool() && first.At("nodes").AsArray().front().At("canonicalId").AsString() == "h0", "Stable hierarchy page");
    params["cursor"] = first.At("nextCursor");
    const auto second = Call(provider, "design.getHierarchy", params).At("result");
    Require(!second.At("truncated").AsBool() && second.At("nodes").AsArray().front().At("canonicalId").AsString() == "h1", "Hierarchy continuation");
    params["depth"] = 1; Require(Call(provider, "design.getHierarchy", params).Contains("error"), "Cursor bound to query scope");
    auto graph = Scope(); graph["moduleName"] = "child"; graph["occurrencePath"] = Json::Array{"h0"}; graph["rootModuleName"] = "top"; graph["includeLeafCells"] = true;
    Require(Call(provider, "design.getModuleGraph", graph).At("result").At("rootModuleName").AsString() == "top", "Occurrence root retained");
    graph["occurrencePath"] = Json::Array{"missing"}; Require(Call(provider, "design.getModuleGraph", graph).At("error").At("data").At("code").AsString() == "OBJECT_NOT_FOUND", "Unknown scope rejected");
}
void TraceTests() {
    SnapshotCatalog catalog; catalog.Publish(Fixture()); Provider provider(catalog);
    auto cone = Call(provider, "design.traceSubgraph", Cone()).At("result");
    Require(cone.At("module").At("cells").AsArray().size() == 3 && !cone.At("truncated").AsBool(), "Cone traversal");
    auto small = Call(provider, "design.traceSubgraph", Cone("u1", 1)).At("result");
    Require(small.At("truncated").AsBool() && small.At("module").At("cells").AsArray().size() == 1, "Node budget");
    auto path = Scope(); path["queryKind"] = "path"; path["starts"] = Json::Array{Object("u0")}; path["ends"] = Json::Array{Object("u2")}; path["maxNodes"] = 10; path["requestId"] = "path"; path["crossHierarchy"] = false;
    Require(Call(provider, "design.traceSubgraph", path).At("result").At("module").At("cells").AsArray().size() == 3, "Directed path");
    path["ends"] = Json::Array{Object("u0")}; path["starts"] = Json::Array{Object("u2")};
    auto empty = Call(provider, "design.traceSubgraph", path).At("result"); Require(empty.At("module").At("cells").AsArray().empty() && !empty.At("truncated").AsBool(), "No path is empty success");
    path["through"] = Json::Array{Object("u1")}; Require(Call(provider, "design.traceSubgraph", path).At("error").At("code").AsInt() == -32602, "Unsupported ordered checkpoints rejected");
    auto invalidRoot = Cone(); invalidRoot["roots"].AsArray()[0]["moduleName"] = "other"; Require(Call(provider, "design.traceSubgraph", invalidRoot).Contains("error"), "Root scope isolation");
    auto token = std::make_shared<std::atomic<bool>>(true);
    try { SubgraphTracer::Trace(catalog.Acquire()->m_modules.at("top"), Cone(), token); Require(false, "Cancel must terminate"); } catch (const ProviderError& error) { Require(error.m_code == "CANCELLED", "Cooperative cancel"); }
    const auto snapshot = catalog.Acquire();
    const auto& original = snapshot->m_modules.at("top");
    auto borrowed = original;
    Require(borrowed.At("nets").IsFrozenArray(), "A copied module can still own frozen nets");
    try { SubgraphTracer::Trace(std::move(borrowed), Cone(), token); Require(false, "Cancel frozen trace"); }
    catch (const ProviderError& error) { Require(error.m_code == "CANCELLED" && error.m_location == "CheckCancelled", "Frozen trace cancellation"); }
    token->store(false);
    Require(SubgraphTracer::Trace(std::move(borrowed), Cone(), token) == cone && original == Fixture().m_modules.at("top"),
        "Direct frozen trace matches checked provider trace without changing its source");
}
void InFlightCancellationTest() {
    SnapshotCatalog catalog(2, 256 * 1024 * 1024); catalog.Publish(Fixture(5000)); Provider provider(catalog);
    auto query = Cone("u2500", 50000); query["faninDepth"] = 64; query["fanoutDepth"] = 64;
    auto future = std::async(std::launch::async, [&] { return Call(provider, "design.traceSubgraph", query, "active"); });
    bool cancelled = false;
    test::CancelClock::time_point sentAt;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(3);
    while (std::chrono::steady_clock::now() < deadline && future.wait_for(std::chrono::milliseconds(0)) != std::future_status::ready) {
        sentAt = test::CancelClock::now();
        auto response = Call(provider, "design.cancelRequest", Json::Object{{"requestId", "trace"}}, "cancel");
        if (response.At("result").At("cancelled").AsBool()) { cancelled = true; break; }
        std::this_thread::yield();
    }
    Require(cancelled, "Cancelled an actually active query");
    const auto result = test::AwaitCancellation(future, sentAt, "trace");
    Require(result.At("error").At("data").At("code").AsString() == "CANCELLED", "Active query returns cancellation");
    Require(!Call(provider, "design.cancelRequest", Json::Object{{"requestId", "active"}}, "cancel").At("result").At("cancelled").AsBool(), "Registry cleaned after cancel");
}
void CheckCopyCancellation(const Json& source, const char* operation) {
    auto token = std::make_shared<std::atomic<bool>>(false);
    std::promise<void> entered;
    auto starting = entered.get_future();
    auto future = std::async(std::launch::async, [&] {
        entered.set_value();
        try { (void)CopyJsonChecked(source, token); return false; }
        catch (const ProviderError& error) { return error.m_code == "CANCELLED"; }
    });
    starting.get();
    // Let the worker enter real nested allocation, then cancel the copy itself
    // rather than a later graph walk. The 5k-cell fixture is bounded JSON.
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
    const auto sentAt = test::CancelClock::now(); token->store(true, std::memory_order_relaxed);
    Require(test::AwaitCancellation(future, sentAt, operation), "In-progress DTO copying observes cancellation");
    Require(source.At("cells").AsArray().size() == 5000 && source.At("connections").AsArray().size() == 10000, "Cancelled copy preserves its immutable source");
    token->store(false);
    const auto small = Json::Object{{"nested", Json::Array{1, Json::Object{{"value", "preserved"}}}}};
    Require(CopyJsonChecked(small, token) == Json(small), "Uncancelled recursive copy preserves JSON structure");
}
void CheckedCopyCancellationTest() {
    auto fixture = Fixture(5000);
    CheckCopyCancellation(fixture.m_modules.at("top"), "copy");
    SnapshotCatalog catalog;
    catalog.Publish(std::move(fixture));
    const auto snapshot = catalog.Acquire();
    const auto& source = snapshot->m_modules.at("top");
    Require(source.At("cells").IsFrozenArray(), "Checked copy exercises the published representation");
    CheckCopyCancellation(source, "frozen copy");
}
void WideLongTraceTest() {
    auto fixture = Fixture(1); auto& module = fixture.m_modules.at("top");
    const std::string longName(16384, 'n');
    auto& net = module.At("nets").AsArray().front(); net["canonicalId"] = longName; net["displayName"] = longName; net["range"] = Json::Object{{"msb", 32767}, {"lsb", 0}};
    auto& signal = module.At("connections").AsArray().front().At("signal"); signal["canonicalId"] = longName; signal["displayName"] = longName;
    auto token = std::make_shared<std::atomic<bool>>(false);
    const auto result = SubgraphTracer::Trace(module, Cone("u0"), token);
    Require(result.At("module").At("cells").AsArray().size() == 1, "Wide long signals use stable views without per-bit name copies");
}
void LongScopeBoundaryBudgetTest() {
    auto fixture = Fixture(64); auto& module = fixture.m_modules.at("top");
    const std::string occurrence(8192, 'h');
    Json::Array path;
    for (unsigned index = 0; index < 32; ++index) path.emplace_back(occurrence);
    module["occurrencePath"] = path;
    for (auto& cell : module.At("cells").AsArray()) cell["blackbox"] = true;
    auto query = Cone("u32", 100); query["occurrencePath"] = path; query["faninDepth"] = 64; query["fanoutDepth"] = 64;
    query.At("roots").AsArray().front()["occurrencePath"] = path;
    auto token = std::make_shared<std::atomic<bool>>(false);
    try { SubgraphTracer::Trace(module, query, token); Require(false, "Repeated boundary paths must be preflighted"); }
    catch (const ProviderError& error) { Require(error.m_code == "BUDGET_EXCEEDED", "Long scope boundaries return typed response budget failure"); }
    Require(module.At("cells").AsArray().size() == 64 && module.At("occurrencePath") == Json(path), "Boundary budget failure preserves its source module");
}
void PathAssignmentTest() {
    auto fixture = Fixture(2);
    auto& module = fixture.m_modules.at("top");
    const auto assign = [](const std::string& id, const std::string& lhs, Json rhs) {
        auto item = Identity(id); item["lhs"] = Signal(lhs); item["rhs"] = std::move(rhs); return item;
    };
    auto unused = Identity("unused"); unused["range"] = nullptr; unused["signalSpan"] = nullptr;
    module["nets"].AsArray().push_back(unused);
    const auto constant = assign("zero", "unused", Json::Object{{"kind", "constant"}, {"bits", "0"}});
    module["assigns"] = Json::Array{constant};
    auto query = Scope(); query["queryKind"] = "path"; query["requestId"] = "alias";
    query["maxNodes"] = 10; query["crossHierarchy"] = false;
    query["starts"] = Json::Array{Object("u1")}; query["ends"] = Json::Array{Object("u0")};
    const auto token = std::make_shared<std::atomic<bool>>(false);
    const auto trace = [&] { return SubgraphTracer::Trace(module, query, token); };
    auto result = trace();
    Require(!result.At("truncated").AsBool() && result.At("boundaries").AsArray().empty(), "No path is a complete empty result");
    for (auto key : {"assigns", "nets", "ports", "cells", "connections"})
        Require(result.At("module").At(key).AsArray().empty(), "No unrelated path evidence");
    query["starts"] = Json::Array{Object("u0")}; query["ends"] = Json::Array{Object("u1")};
    Require(trace().At("module").At("assigns").AsArray().empty(), "An unrelated constant is not on the selected path");
    module["cells"] = Json::Array{}; module["connections"] = Json::Array{};
    for (const auto& name : {"n0", "n2"}) {
        auto port = Identity(name); port["direction"] = std::string(name) == "n0" ? "input" : "output";
        port["range"] = nullptr; port["signalSpan"] = nullptr; module["ports"].AsArray().push_back(port);
    }
    const auto first = assign("a", "n1", Signal("n0")), last = assign("b", "n2", Signal("n1"));
    module["assigns"] = Json::Array{last, constant, first};
    const auto original = module;
    query["starts"] = Json::Array{Object("n0", "port")}; query["ends"] = Json::Array{Object("n2", "port")};
    result = trace();
    Require(result.At("module").At("assigns") == Json(Json::Array{last, first}) &&
        result.At("module").At("ports").AsArray().size() == 2, "A ports-only alias chain must survive projection");
    query["maxNodes"] = 1;
    result = trace();
    Require(result.At("truncated").AsBool() && result.At("module").At("assigns").AsArray().empty() &&
        result.At("boundaries").AsArray().front().At("reason").AsString() == "budget", "Truncation never exposes an assignment-only path");
    Require(module == original, "Projecting assignments must not mutate the source");
}
void PortEndpointTest() {
    auto fixture = Fixture(); auto& module = fixture.m_modules.at("top");
    Json::Array ports;
    for (const auto& name : {"n0", "n3"}) {
        auto port = Identity(name); port["direction"] = std::string(name) == "n0" ? "input" : "output"; port["range"] = nullptr; port["signalSpan"] = nullptr; ports.push_back(port);
    }
    module["ports"] = ports;
    auto query = Scope(); query["queryKind"] = "path"; query["starts"] = Json::Array{Object("n0", "port")}; query["ends"] = Json::Array{Object("n3", "port")}; query["crossHierarchy"] = false; query["maxNodes"] = 10; query["requestId"] = "ports";
    auto token = std::make_shared<std::atomic<bool>>(false);
    const auto path = SubgraphTracer::Trace(module, query, token).At("module");
    Require(path.At("ports").AsArray().size() == 2 && path.At("cells").AsArray().size() == 3, "Typed port endpoints retained");
    std::reverse(module.At("cells").AsArray().begin(), module.At("cells").AsArray().end());
    std::reverse(module.At("connections").AsArray().begin(), module.At("connections").AsArray().end());
    std::reverse(module.At("ports").AsArray().begin(), module.At("ports").AsArray().end());
    const auto reversed = SubgraphTracer::Trace(module, query, token).At("module");
    Require(path.At("cells") == reversed.At("cells") && path.At("ports") == reversed.At("ports"), "Permutation preserves path and endpoints");
}
} // namespace
int main() {
    try { JsonTests(); JsonStringEncodingTests(); CatalogTests(); ProviderTests(); HierarchyTests(); TraceTests(); PortEndpointTest(); PathAssignmentTest(); WideLongTraceTest(); LongScopeBoundaryBudgetTest(); CheckedCopyCancellationTest(); InFlightCancellationTest(); std::cout << "CoreTests passed\n"; return 0; }
    catch (const std::exception& error) { std::cerr << "CoreTests failed: " << error.what() << '\n'; return 1; }
}
