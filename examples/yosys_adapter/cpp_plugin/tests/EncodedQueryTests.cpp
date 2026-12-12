#include "Provider.hpp"
#include "CancellationDeadline.hpp"
#include <chrono>
#include <future>
#include <iostream>
#include <thread>

using namespace ngb;
namespace {
void Require(bool condition, const char* message) { if (!condition) throw std::runtime_error(message); }
Json Identity(const std::string& id) { return Json::Object{{"canonicalId", id}, {"displayName", id}, {"escaped", false}}; }
Json Signal(const std::string& id) { auto value = Identity(id); value["kind"] = "reference"; value["signalSpan"] = nullptr; return value; }
Snapshot Fixture(std::size_t count = 3) {
    Snapshot snapshot; snapshot.m_topModules = {"top"}; auto module = Identity("top");
    module["designId"] = snapshot.m_designId; module["sourceRevision"] = 1; module["occurrencePath"] = Json::Array{};
    for (const auto* key : {"parameterBinding", "ports", "nets", "cells", "connections", "assigns", "diagnostics"}) module[key] = Json::Array{};
    for (std::size_t index = 0; index <= count; ++index) {
        auto net = Identity("n" + std::to_string(index)); net["range"] = nullptr; net["signalSpan"] = nullptr; module.At("nets").AsArray().push_back(net);
    }
    for (std::size_t index = 0; index < count; ++index) {
        auto cell = Identity("u" + std::to_string(index)); cell["type"] = "BUF"; cell["isHinst"] = false; cell["moduleName"] = nullptr; cell["parameterBinding"] = Json::Array{};
        auto input = Identity("A"), output = Identity("Y"); input["direction"] = "input"; output["direction"] = "output"; input["range"] = nullptr; output["range"] = nullptr;
        cell["pins"] = Json::Array{input, output}; module.At("cells").AsArray().push_back(cell);
        module.At("connections").AsArray().emplace_back(Json::Object{{"cellId", cell.At("canonicalId")}, {"pinId", "A"}, {"signal", Signal("n" + std::to_string(index))}});
        module.At("connections").AsArray().emplace_back(Json::Object{{"cellId", cell.At("canonicalId")}, {"pinId", "Y"}, {"signal", Signal("n" + std::to_string(index + 1))}});
    }
    snapshot.m_modules.emplace("top", std::move(module)); return snapshot;
}
Json Scope() { return Json::Object{{"designId", "yosys-design"}, {"revision", 1}, {"moduleName", "top"}, {"occurrencePath", Json::Array{}}, {"includeLeafCells", true}}; }
Json Request(Json params, const Json& id = "encoded", const std::string& method = "design.getModuleGraph") {
    Json::Object request; request.emplace("jsonrpc", "2.0"); request.emplace("id", id); request.emplace("method", method); request.emplace("params", std::move(params)); return request;
}
Json Envelope() { return Json::Object{{"jsonrpc", "2.0"}, {"id", "projection"}, {"result", nullptr}}; }
void EquivalentProjection(const Json& base, const Json::Object& overrides) {
    const auto original = base.Dump();
    auto materialized = base;
    for (const auto& entry : overrides) materialized[entry.first] = entry.second;
    auto expected = Envelope(); expected["result"] = std::move(materialized);
    const auto encoded = Json::DumpWithObjectFieldProjection(Envelope(), "result", base, overrides);
    Require(encoded == expected.Dump() && Json::Parse(encoded) == expected, "Projected encoding matches the ordinary complete envelope byte-for-byte");
    Require(base.Dump() == original, "Projection preserves its source object");
}
void BothReject(const Json& base, const Json::Object& overrides) {
    auto materialized = base;
    for (const auto& entry : overrides) materialized[entry.first] = entry.second;
    auto expected = Envelope(); expected["result"] = std::move(materialized);
    bool ordinaryRejected = false, projectionRejected = false;
    try { (void)expected.Dump(); } catch (const std::invalid_argument&) { ordinaryRejected = true; }
    try { (void)Json::DumpWithObjectFieldProjection(Envelope(), "result", base, overrides); } catch (const std::invalid_argument&) { projectionRejected = true; }
    Require(ordinaryRejected && projectionRejected, "Projection preserves ordinary full-envelope JSON budgets");
}
void EncoderTests() {
    const auto base = Json::Object{{"a", 1}, {"nested", Json::Array{"\xe4\xb8\xad\xe6\x96\x87", "\xf0\x9f\x98\x80", "line\nquote\""}}, {"occurrencePath", Json::Array{}}, {"z", false}};
    EquivalentProjection(base, {});
    EquivalentProjection(base, Json::Object{{"a", 2}, {"occurrencePath", Json::Array{"h0"}}, {"rootModuleName", "root"}, {"newKey", nullptr}});
    std::string controls;
    for (unsigned value = 0; value < 32; ++value) controls += char(value);
    const auto spelling = controls + "\"\\/" + std::string("\xe4\xb8\xad\xf0\x9f\x98\x80");
    const auto escapedBase = Json::Object{{spelling, spelling}, {"occurrencePath", Json::Array{}}, {"longAscii", std::string(65536, 'a')}};
    EquivalentProjection(escapedBase, Json::Object{{"occurrencePath", Json::Array{spelling}}, {"rootModuleName", spelling}});
    std::string supplementary;
    supplementary.reserve(4 * 32768);
    for (unsigned index = 0; index < 32768; ++index) supplementary += "\xf0\x9f\x98\x80";
    EquivalentProjection(base, Json::Object{{"rootModuleName", supplementary}});
    BothReject(base, Json::Object{{"rootModuleName", supplementary + "a"}});
    BothReject(base, Json::Object{{"constructor", false}});
    BothReject(base, Json::Object{{"badUtf8", std::string("\xc0\xaf")}});
    Json deep = nullptr;
    for (unsigned index = 0; index < 63; ++index) { Json::Array level; level.push_back(std::move(deep)); deep = std::move(level); }
    BothReject(Json::Object{{"deep", std::move(deep)}}, {});
    Json::Array texts(125, Json(std::string(65520, 'a')));
    BothReject(Json::Object{{"texts", std::move(texts)}}, Json::Object{{"occurrencePath", Json::Array(4, Json(std::string(65520, 'b')))}});
    Json::Array escaped(80, Json(std::string(65520, '\1')));
    BothReject(Json::Object{{"escaped", std::move(escaped)}}, Json::Object{{"occurrencePath", Json::Array(8, Json(std::string(65520, '\2')))}});
    Json::Array groups;
    for (unsigned index = 0; index < 5; ++index) groups.emplace_back(Json::Array(index == 4 ? 199991 : 200000, Json(nullptr)));
    BothReject(Json::Object{{"groups", std::move(groups)}}, {});
    unsigned checkpoints = 0;
    try {
        Json large = Json::Object{{"items", Json::Array(1000, Json(1))}};
        Json::DumpWithObjectFieldProjection(Envelope(), "result", large, {}, [&] {
            if (++checkpoints == 3) throw ProviderError("CANCELLED", "Read-only request cancelled");
        });
        Require(false, "Encoder cancellation must escape");
    } catch (const ProviderError& error) { Require(error.m_code == "CANCELLED" && checkpoints == 3, "Borrowed encoder checks cancellation during the stream"); }
}
void ProviderTests() {
    auto fixture = Fixture(); auto child = fixture.m_modules.at("top"); child["canonicalId"] = "child"; child["displayName"] = "child";
    fixture.m_modules.emplace("child", child);
    for (const auto* id : {"h0", "h1"}) {
        auto cell = fixture.m_modules.at("top").At("cells").AsArray().front(); cell["canonicalId"] = id; cell["displayName"] = id; cell["isHinst"] = true; cell["type"] = "child"; cell["moduleName"] = "child";
        fixture.m_modules.at("top").At("cells").AsArray().push_back(cell);
    }
    SnapshotCatalog catalog; catalog.Publish(fixture); Provider provider(catalog);
    const auto compare = [&](const Json& request) { const auto owned = provider.Handle(request); const auto encoded = provider.HandleEncoded(request); Require(encoded == owned.Dump(), "Provider encoded and owned APIs have identical wire semantics"); };
    compare(Request(Scope())); auto summary = Scope(); summary["includeLeafCells"] = false; compare(Request(summary));
    auto occurrence = Scope(); occurrence["moduleName"] = "child"; occurrence["rootModuleName"] = "top";
    for (const auto* id : {"h0", "h1", "h0"}) { occurrence["occurrencePath"] = Json::Array{id}; compare(Request(occurrence)); }
    Require(catalog.Acquire()->m_modules.at("child").At("occurrencePath").AsArray().empty() && !catalog.Acquire()->m_modules.at("child").Contains("rootModuleName"), "Scope projection never mutates the immutable module");
    occurrence["occurrencePath"] = Json::Array{"missing"}; compare(Request(occurrence));
    auto invalid = Scope(); invalid["includeLeafCells"] = "true"; compare(Request(invalid));
    invalid = Scope(); invalid["revision"] = 99; compare(Request(invalid));
    { SnapshotCatalog::WriteGuard busy(catalog); compare(Request(Scope())); }
    compare(Request(Json::Object{}, "capabilities", "provider.getCapabilities"));
    compare(Request(Json::Object{}, "info", "design.getInfo"));
    auto timing = Scope(); timing.AsObject().erase("includeLeafCells"); timing["scope"] = "module"; timing["corner"] = "default"; timing["mode"] = "default";
    compare(Request(timing, "timing", "timing.getOverlay")); timing["scope"] = "invalid"; compare(Request(timing, "timing", "timing.getOverlay"));
    provider.CancelAll(); compare(Request(Scope()));
}
void PinnedSnapshotTest() {
    SnapshotCatalog catalog(1); catalog.Publish(Fixture(100)); auto pinned = catalog.Acquire(1);
    unsigned callbacks = 0;
    const auto response = Json::DumpWithObjectFieldProjection(Envelope(), "result", pinned->m_modules.at("top"), {}, [&] {
        if (++callbacks == 2) catalog.Publish(Fixture(2));
    });
    Require(Json::Parse(response).At("result").At("sourceRevision").AsInt() == 1 && catalog.CurrentRevision() == 2, "Pinned old revision stays valid through encoding and concurrent retirement");
    try { catalog.Acquire(1); Require(false, "Old revision must be evicted"); } catch (const ProviderError& error) { Require(error.m_code == "STALE_REVISION", "Later old-revision requests remain stale"); }
}
void InFlightCancellationTest() {
    SnapshotCatalog catalog; catalog.Publish(Fixture(5000)); Provider provider(catalog);
    auto future = std::async(std::launch::async, [&] { return provider.HandleEncoded(Request(Scope())); });
    bool accepted = false;
    test::CancelClock::time_point sentAt;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(3);
    while (std::chrono::steady_clock::now() < deadline && future.wait_for(std::chrono::milliseconds(0)) != std::future_status::ready) {
        sentAt = test::CancelClock::now();
        const auto result = provider.Handle(Request(Json::Object{{"requestId", "encoded"}}, "cancel", "design.cancelRequest"));
        if (result.At("result").At("cancelled").AsBool()) { accepted = true; break; }
        std::this_thread::yield();
    }
    Require(accepted, "Borrowed encoded query accepts cancellation");
    const auto response = Json::Parse(test::AwaitCancellation(future, sentAt, "encoded"));
    Require(response.At("id").AsString() == "encoded" && response.At("error").At("data").At("code").AsString() == "CANCELLED", "An accepted cancellation cannot commit a partial/success encoded body");
    Require(catalog.CurrentRevision() == 1, "Encoding cancellation preserves snapshots");
    Require(!provider.Handle(Request(Json::Object{{"requestId", "encoded"}}, "cancel", "design.cancelRequest")).At("result").At("cancelled").AsBool(), "Cancelled encoded request leaves no active registration");
}
} // namespace
int main() {
    try { EncoderTests(); ProviderTests(); PinnedSnapshotTest(); InFlightCancellationTest(); std::cout << "EncodedQueryTests passed\n"; return 0; }
    catch (const std::exception& error) { std::cerr << "EncodedQueryTests failed: " << error.what() << '\n'; return 1; }
}
