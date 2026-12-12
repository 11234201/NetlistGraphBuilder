#include "Provider.hpp"
#include "CancellationDeadline.hpp"
#include <algorithm>
#include <chrono>
#include <future>
#include <iostream>
#include <thread>

using namespace ngb;
namespace {
void Require(bool condition, const char* message) { if (!condition) throw std::runtime_error(message); }
Json Identity(const std::string& id) { return Json::Object{{"canonicalId", id}, {"displayName", id}, {"escaped", false}}; }
Json Cell(const std::string& id, const std::string& target = {}) {
    auto cell = Identity(id);
    cell["type"] = target.empty() ? "BUF" : target; cell["isHinst"] = !target.empty();
    cell["moduleName"] = target.empty() ? Json(nullptr) : Json(target);
    cell["parameterBinding"] = Json::Array{}; cell["pins"] = Json::Array{};
    return cell;
}
Json Module(const std::string& name, Json::Array cells = {}) {
    auto module = Identity(name);
    module["designId"] = "yosys-design"; module["sourceRevision"] = 1; module["occurrencePath"] = Json::Array{};
    for (const auto* key : {"parameterBinding", "ports", "nets", "connections", "assigns", "diagnostics"}) module[key] = Json::Array{};
    module["cells"] = std::move(cells);
    return module;
}
Json Params(Json::Array parent = {}, std::int64_t depth = 1, std::int64_t limit = 100000) {
    Json::Object params;
    params.emplace("designId", "yosys-design"); params.emplace("revision", 1); params.emplace("parentOccurrencePath", std::move(parent));
    params.emplace("depth", depth); params.emplace("limit", limit); params.emplace("cursor", nullptr);
    return params;
}
Json Request(Json params, const Json& id = "hierarchy", const std::string& method = "design.getHierarchy") {
    Json::Object request;
    request.emplace("jsonrpc", "2.0"); request.emplace("id", id); request.emplace("method", method); request.emplace("params", std::move(params));
    return request;
}
Json Read(Provider& provider, const Json& params) {
    auto response = Json::Parse(provider.HandleEncoded(Request(params)));
    Require(response.Contains("result"), "Hierarchy read succeeds");
    return std::move(response.At("result"));
}
void InvalidCursor(Provider& provider, const Json& params) {
    const auto response = provider.Handle(Request(params));
    Require(response.Contains("error") && response.At("error").At("code").AsInt() == -32602, "Malformed or mismatched hierarchy cursor is invalid params");
}
Snapshot OrderedFixture(bool reverse = false) {
    Snapshot snapshot; snapshot.m_topModules = {"top"};
    Json::Array root{Cell("z", "branch"), Cell("a", "branch"), Cell("leaf"), Cell("unavailable", "missing")};
    Json::Array nested{Cell("z_child", "bottom"), Cell("a_cycle", "top"), Cell("leaf")};
    if (reverse) { std::reverse(root.begin(), root.end()); std::reverse(nested.begin(), nested.end()); }
    snapshot.m_modules.emplace("top", Module("top", std::move(root)));
    snapshot.m_modules.emplace("branch", Module("branch", std::move(nested)));
    snapshot.m_modules.emplace("bottom", Module("bottom"));
    return snapshot;
}
void PaginationTests() {
    SnapshotCatalog catalog; catalog.Publish(OrderedFixture()); Provider provider(catalog);
    auto params = Params({}, 3, 100000);
    const auto complete = Read(provider, params);
    const auto& expected = complete.At("nodes").AsArray();
    Require(expected.size() == 6 && !complete.At("truncated").AsBool() && complete.At("nextCursor").IsNull(), "Breadth-first hierarchy ends naturally");
    Require(expected[0].At("canonicalId").AsString() == "a" && expected[1].At("canonicalId").AsString() == "z" &&
        expected[2].At("canonicalPath") == Json(Json::Array{"a", "a_cycle"}) && expected[2].At("isCycle").AsBool() &&
        expected[3].At("canonicalPath") == Json(Json::Array{"a", "z_child"}) &&
        expected[0].At("childCount").AsInt() == 2 && expected[0].At("leafCount").AsInt() == 1,
        "Canonical BFS order, complete paths, cycle and definition counts are preserved");
    Json::Array collected;
    params["limit"] = 1;
    std::string priorCursor;
    do {
        const auto page = Read(provider, params);
        Require(page.At("nodes").AsArray().size() == 1, "A small page materializes only its requested node");
        collected.push_back(page.At("nodes").AsArray().front());
        params["cursor"] = page.At("nextCursor");
        if (!params.At("cursor").IsNull()) {
            Require(page.At("truncated").AsBool() && params.At("cursor").AsString() != priorCursor, "Pagination advances its immutable cursor");
            priorCursor = params.At("cursor").AsString();
        } else Require(!page.At("truncated").AsBool(), "The final ordinary page is complete");
    } while (!params.At("cursor").IsNull());
    Require(collected == expected, "Concatenated small pages equal the complete BFS result");
    SnapshotCatalog reordered; reordered.Publish(OrderedFixture(true)); Provider reorderedProvider(reordered);
    Require(Read(reorderedProvider, Params({}, 3)) == complete, "Input cell permutations do not change hierarchy ordering");
    params = Params({"a"}, 1, 1); params["rootModuleName"] = "top";
    const auto scoped = Read(provider, params);
    Require(scoped.At("rootModuleName").AsString() == "top" && scoped.At("nodes").AsArray().front().At("canonicalPath") == Json(Json::Array{"a", "a_cycle"}), "A scoped page retains its full root-relative path");
    auto invalid = Params({}, 2, 1); invalid["cursor"] = scoped.At("nextCursor"); InvalidCursor(provider, invalid);
    params = Params({}, 3, 1); const auto first = Read(provider, params); const auto valid = first.At("nextCursor");
    for (const auto& bad : Json::Array{Json(""), Json("not-json"), Json(7), Json(std::string(4097, 'a'))}) { params["cursor"] = bad; InvalidCursor(provider, params); }
    auto cursor = Json::Parse(valid.AsString());
    for (const auto& offset : Json::Array{Json(-1), Json(0.5), Json(100001), Json(7)}) {
        auto modified = cursor; modified["offset"] = offset; params["cursor"] = modified.Dump(); InvalidCursor(provider, params);
    }
    auto modified = cursor; modified["extra"] = true; params["cursor"] = modified.Dump(); InvalidCursor(provider, params);
    params["cursor"] = valid; params["depth"] = 2; InvalidCursor(provider, params);
    params = Params({}, 3, 1); modified = cursor; modified["offset"] = 6; params["cursor"] = modified.Dump();
    const auto end = Read(provider, params);
    Require(end.At("nodes").AsArray().empty() && !end.At("truncated").AsBool(), "A cursor at the exact end remains valid");
    Require(Read(provider, Params({"a", "z_child"})).At("nodes").AsArray().empty(), "An empty definition returns an ordinary empty page");
}
void UnicodeCursorTests() {
    std::string root;
    for (unsigned index = 0; index < 1500; ++index) root += "\xe4\xb8\xad";
    Snapshot snapshot; snapshot.m_topModules = {root};
    snapshot.m_modules.emplace(root, Module(root, Json::Array{Cell("first", "empty"), Cell("second", "empty")}));
    snapshot.m_modules.emplace("empty", Module("empty"));
    SnapshotCatalog catalog; catalog.Publish(std::move(snapshot)); Provider provider(catalog);
    auto params = Params({}, 1, 1); params["rootModuleName"] = root;
    const auto first = Read(provider, params); const auto cursor = first.At("nextCursor");
    Require(cursor.IsString() && cursor.AsString().size() > 4096 && Json::TextLength(cursor.AsString()) <= 4096, "A valid Unicode cursor can exceed 4096 UTF-8 bytes");
    params["cursor"] = cursor;
    const auto second = Read(provider, params);
    Require(second.At("nodes").AsArray().front().At("canonicalId").AsString() == "second" && !second.At("truncated").AsBool(), "The emitted Unicode cursor is accepted as continuation");
    std::string oversized;
    for (unsigned index = 0; index < 4097; ++index) oversized += "\xe4\xb8\xad";
    params["cursor"] = std::move(oversized);
    InvalidCursor(provider, params);
}
struct ScopedFixture { Snapshot m_snapshot; Json::Array m_parent; };
ScopedFixture WideFixture(std::size_t width, std::size_t levels, std::size_t nameLength) {
    ScopedFixture fixture; fixture.m_snapshot.m_topModules = {"m0"};
    const std::string name(nameLength, 'x');
    for (std::size_t index = 0; index < levels; ++index) {
        const auto current = "m" + std::to_string(index), next = "m" + std::to_string(index + 1);
        fixture.m_snapshot.m_modules.emplace(current, Module(current, Json::Array{Cell(name, next)}));
        fixture.m_parent.emplace_back(name);
    }
    Json::Array children;
    for (std::size_t index = 0; index < width; ++index) children.push_back(Cell("h" + std::to_string(index), "empty"));
    const auto current = "m" + std::to_string(levels);
    fixture.m_snapshot.m_modules.emplace(current, Module(current, std::move(children)));
    fixture.m_snapshot.m_modules.emplace("empty", Module("empty"));
    return fixture;
}
void WideLongScopeTest() {
    auto fixture = WideFixture(10000, 15, 65530);
    SnapshotCatalog catalog; catalog.Publish(std::move(fixture.m_snapshot)); Provider provider(catalog);
    const auto before = catalog.Acquire()->m_modules.at("m15").At("cells").AsArray().size();
    const auto page = Read(provider, Params(fixture.m_parent, 2, 1));
    const auto& nodes = page.At("nodes").AsArray();
    Require(nodes.size() == 1 && nodes.front().At("canonicalPath").AsArray().size() == 16 && nodes.front().At("canonicalId").AsString() == "h0", "A wide long-scope request constructs a single complete node");
    Require(page.At("truncated").AsBool() && page.At("nextCursor").IsNull(), "An unencodable long-scope cursor is an explicit non-resumable partial page");
    Require(catalog.Acquire()->m_modules.at("m15").At("cells").AsArray().size() == before &&
        catalog.Acquire()->m_modules.at("m15").At("occurrencePath").AsArray().empty(), "Pagination leaves immutable definitions unchanged");
}
void ResponseBudgetTests() {
    // Both definitions are legal published DTOs. Only repeated response paths
    // exceed the aggregate UTF-16 budget, so a page must stop before copying.
    auto fixture = WideFixture(20, 2, 65530);
    SnapshotCatalog catalog; catalog.Publish(std::move(fixture.m_snapshot)); Provider provider(catalog);
    auto params = Params(fixture.m_parent, 1, 100000);
    auto page = Read(provider, params);
    Require(page.At("nodes").AsArray().size() == 20 && !page.At("truncated").AsBool(), "A legal large hierarchy response is not rejected by a private smaller budget");
    fixture = WideFixture(100, 2, 65530);
    SnapshotCatalog bounded; bounded.Publish(std::move(fixture.m_snapshot)); Provider boundedProvider(bounded);
    page = Read(boundedProvider, Params(fixture.m_parent));
    const auto size = page.At("nodes").AsArray().size();
    Require(size > 0 && size < 100 && page.At("truncated").AsBool() && page.At("nextCursor").IsNull(), "Aggregate response text is bounded before expanding every path");
    // Each binding and source definition also satisfies the public DTO shape.
    // Its source text fits; projecting it beside four long ancestors does not.
    auto single = WideFixture(1, 4, 65530);
    Json::Array binding;
    for (unsigned index = 0; index < 125; ++index) {
        auto parameter = Identity("p" + std::to_string(index)); parameter["value"] = std::string(65520, 'v'); binding.push_back(std::move(parameter));
    }
    single.m_snapshot.m_modules.at("m4").At("cells").AsArray().front()["parameterBinding"] = std::move(binding);
    SnapshotCatalog singleCatalog; singleCatalog.Publish(std::move(single.m_snapshot)); Provider singleProvider(singleCatalog);
    std::size_t records = 0; Json record; std::exception_ptr original;
    singleProvider.SetDiagnosticSink([&](const Json& value, std::exception_ptr error) { ++records; record = value; original = error; });
    const auto response = singleProvider.Handle(Request(Params(single.m_parent)));
    Require(response.Contains("error") && response.At("error").At("data").At("code").AsString() == "BUDGET_EXCEEDED", "A first node that cannot fit the original text budget fails explicitly");
    Require(records == 1 && original && record.At("details").At("code").AsString() == "BUDGET_EXCEEDED" &&
        record.At("details").At("documentRevision").AsInt() == 1, "A hierarchy budget failure keeps one owning diagnostic, original exception and requested revision");
    Require(singleCatalog.CurrentRevision() == 1, "A hierarchy budget failure preserves its source snapshot");
    auto atLimit = WideFixture(1, 64, 1);
    SnapshotCatalog depthCatalog; depthCatalog.Publish(std::move(atLimit.m_snapshot)); Provider depthProvider(depthCatalog);
    const auto depthPage = Read(depthProvider, Params(atLimit.m_parent));
    Require(depthPage.At("nodes").AsArray().empty() && depthPage.At("truncated").AsBool() && depthPage.At("nextCursor").IsNull(), "A path at 64 components never emits an illegal 65-component DTO");
    atLimit.m_parent.pop_back();
    const auto lastLegal = Read(depthProvider, Params(atLimit.m_parent, 2));
    Require(lastLegal.At("nodes").AsArray().size() == 1 && lastLegal.At("nodes").AsArray().front().At("canonicalPath").AsArray().size() == 64 &&
        lastLegal.At("truncated").AsBool() && lastLegal.At("nextCursor").IsNull(), "A last legal path is marked partial when requested descendants exceed the path-depth budget");
}
Snapshot RepeatedBinding(std::size_t occurrences, std::size_t parameters, const Json& value) {
    Snapshot snapshot; snapshot.m_topModules = {"top"};
    Json::Array instances;
    for (std::size_t index = 0; index < occurrences; ++index) instances.push_back(Cell("h" + std::to_string(index), "branch"));
    auto cell = Cell("nested", "empty"); Json::Array binding;
    for (std::size_t index = 0; index < parameters; ++index) {
        auto parameter = Identity("p" + std::to_string(index)); parameter["displayName"] = "p"; parameter["value"] = value;
        binding.push_back(std::move(parameter));
    }
    cell["parameterBinding"] = std::move(binding);
    Json::Array nested; nested.push_back(std::move(cell));
    snapshot.m_modules.emplace("top", Module("top", std::move(instances)));
    snapshot.m_modules.emplace("branch", Module("branch", std::move(nested)));
    snapshot.m_modules.emplace("empty", Module("empty"));
    return snapshot;
}
std::size_t TextUnits(const Json& value) {
    if (value.IsString()) return Json::TextLength(value.AsString());
    std::size_t units = 0;
    if (value.IsArray()) for (const auto& item : value.AsArray()) units += TextUnits(item);
    if (value.IsObject()) for (const auto& item : value.AsObject()) units += Json::TextLength(item.first) + TextUnits(item.second);
    return units;
}
void ValueAndByteBudgetTests() {
    {
        // 128 repeated parameter values fill all but 0..127 UTF-16 units.
        // Changing only the request id must give a shorter, resumable page.
        SnapshotCatalog empty; empty.Publish(RepeatedBinding(2, 64, ""));
        Provider sample(empty);
        const auto overhead = TextUnits(sample.Handle(Request(Params({}, 2), "x")));
        SnapshotCatalog catalog; catalog.Publish(RepeatedBinding(2, 64, std::string((Json::MaxText - overhead) / 128, 'v')));
        Provider provider(catalog);
        const auto shortId = provider.Handle(Request(Params({}, 2), "x"));
        Require(shortId.At("result").At("nodes").AsArray().size() == 4 && !shortId.Dump().empty(), "The short envelope fits a full page");
        const auto longId = Json::Parse(provider.HandleEncoded(Request(Params({}, 2), std::string(256, 'x'))));
        Require(longId.At("result").At("nodes").AsArray().size() == 3 && longId.At("result").At("nextCursor").IsString(),
            "The larger envelope returns a resumable prefix rather than failing during encoding");
    }
    {
        SnapshotCatalog catalog; catalog.Publish(RepeatedBinding(52, 4096, false)); Provider provider(catalog);
        auto response = provider.Handle(Request(Params({}, 2)));
        Require(response.Contains("result"), "The value budget produces a legal prefix");
        const auto& result = response.At("result");
        Require(result.At("nodes").AsArray().size() == 100 && result.At("truncated").AsBool() && result.At("nextCursor").IsString(), "Repeated valid bindings stop at the public one-million-value budget and retain a cursor");
        Require(!response.Dump().empty(), "The value-limited prefix satisfies the complete JSON-RPC envelope budget");
        auto params = Params({}, 2); params["cursor"] = result.At("nextCursor");
        const auto rest = Read(provider, params);
        Require(rest.At("nodes").AsArray().size() == 4 && !rest.At("truncated").AsBool(), "The value-budget continuation resumes at the first unreturned node");
    }
    {
        // Escaping, rather than UTF-16 text, is the limiting cost here. Both
        // occurrences would total under MaxText but exceed the real MaxBytes.
        SnapshotCatalog catalog; catalog.Publish(RepeatedBinding(2, 60, std::string(65520, '\1'))); Provider provider(catalog);
        auto response = provider.Handle(Request(Params({}, 2)));
        Require(response.Contains("result"), "The byte budget produces a legal prefix");
        const auto& result = response.At("result");
        Require(result.At("nodes").AsArray().size() == 3 && result.At("truncated").AsBool() && result.At("nextCursor").IsString(), "Escaped text is charged at the original 32MiB encoded-byte budget before copying");
        Require(response.Dump().size() < Json::MaxBytes, "The byte-limited prefix encodes within the real envelope bound");
        auto params = Params({}, 2); params["cursor"] = result.At("nextCursor");
        const auto rest = Read(provider, params);
        Require(rest.At("nodes").AsArray().size() == 1 && !rest.At("truncated").AsBool(), "The byte-budget continuation returns the remaining complete binding");
    }
}
void CancellationTest() {
    // Sorting/replaying a wide immutable definition remains cancellation-aware.
    auto fixture = WideFixture(50000, 0, 0);
    SnapshotCatalog catalog; catalog.Publish(std::move(fixture.m_snapshot)); Provider provider(catalog);
    auto future = std::async(std::launch::async, [&] { return provider.HandleEncoded(Request(Params({}, 1, 50000), "cancel-hierarchy")); });
    bool accepted = false;
    test::CancelClock::time_point sentAt;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(3);
    while (std::chrono::steady_clock::now() < deadline && future.wait_for(std::chrono::milliseconds(0)) != std::future_status::ready) {
        sentAt = test::CancelClock::now();
        const auto reply = provider.Handle(Request(Json::Object{{"requestId", "cancel-hierarchy"}}, "cancel", "design.cancelRequest"));
        if (reply.At("result").At("cancelled").AsBool()) { accepted = true; break; }
        std::this_thread::yield();
    }
    Require(accepted, "An actually active hierarchy query accepts cancellation");
    const auto response = Json::Parse(test::AwaitCancellation(future, sentAt, "hierarchy"));
    Require(response.At("error").At("data").At("code").AsString() == "CANCELLED", "Accepted hierarchy cancellation cannot publish a success page");
    const auto later = provider.Handle(Request(Json::Object{{"requestId", "cancel-hierarchy"}}, "cancel", "design.cancelRequest"));
    Require(!later.At("result").At("cancelled").AsBool() && catalog.CurrentRevision() == 1, "Cancellation clears registration and preserves the immutable snapshot");
}
} // namespace
int main() {
    try { PaginationTests(); UnicodeCursorTests(); WideLongScopeTest(); ResponseBudgetTests(); ValueAndByteBudgetTests(); CancellationTest(); std::cout << "HierarchyTests passed\n"; return 0; }
    catch (const std::exception& error) { std::cerr << "HierarchyTests failed: " << error.what() << '\n'; return 1; }
}
