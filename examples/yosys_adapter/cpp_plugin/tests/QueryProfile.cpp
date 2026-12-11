// Optional developer profiler. Feed one real getModuleGraph result from the
// benchmark design; this is deliberately not a replacement benchmark or CTest.
#include "Provider.hpp"
#include "LoopbackHttpServer.hpp"
#include <algorithm>
#include <arpa/inet.h>
#include <chrono>
#include <fstream>
#include <iostream>
#include <sys/socket.h>
#include <unistd.h>

using namespace ngb;
namespace {
using Clock = std::chrono::steady_clock;
double Milliseconds(Clock::time_point start) { return std::chrono::duration<double, std::milli>(Clock::now() - start).count(); }
Json Summary(const std::vector<double>& values) {
    auto sorted = values; std::sort(sorted.begin(), sorted.end());
    Json::Array raw; for (auto value : values) raw.emplace_back(value);
    return Json::Object{{"p50Ms", sorted[(sorted.size() + 1) / 2 - 1]}, {"p95Ms", sorted[(sorted.size() * 95 + 99) / 100 - 1]}, {"samplesMs", raw}};
}
std::string HttpRoundtrip(std::uint16_t port, const std::string& token, const std::string& body) {
    const int descriptor = socket(AF_INET, SOCK_STREAM, 0);
    if (descriptor < 0) throw std::runtime_error("Profile socket failed");
    struct Owner { int m_descriptor; ~Owner() { close(m_descriptor); } } owner{descriptor};
    timeval timeout{10, 0}; setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
    setsockopt(descriptor, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
    sockaddr_in address{}; address.sin_family = AF_INET; address.sin_port = htons(port); address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(descriptor, reinterpret_cast<sockaddr*>(&address), sizeof(address)) < 0) throw std::runtime_error("Profile connect failed");
    const auto request = "POST /rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nAuthorization: Bearer " + token +
        "\r\nContent-Length: " + std::to_string(body.size()) + "\r\nConnection: close\r\n\r\n" + body;
    std::size_t sent = 0;
    while (sent < request.size()) {
        const auto count = send(descriptor, request.data() + sent, request.size() - sent, MSG_NOSIGNAL);
        if (count <= 0) throw std::runtime_error("Profile send failed");
        sent += std::size_t(count);
    }
    std::string response; char block[32768];
    for (;;) {
        const auto count = recv(descriptor, block, sizeof(block), 0);
        if (count < 0) throw std::runtime_error("Profile receive failed");
        if (count == 0) break;
        response.append(block, std::size_t(count));
    }
    if (response.rfind("HTTP/1.1 200 ", 0) != 0) throw std::runtime_error("Profile HTTP request failed");
    return response;
}
} // namespace
int main(int argc, char** argv) {
    try {
        if (argc != 2) throw std::runtime_error("Usage: QueryProfile module-result.json");
        std::ifstream input(argv[1], std::ios::binary | std::ios::ate);
        if (!input || input.tellg() < 0 || input.tellg() > std::streamoff(Json::MaxBytes)) throw std::runtime_error("Profile input exceeds JSON budget");
        const auto bytes = std::size_t(input.tellg()); input.seekg(0);
        std::string text(bytes, '\0'); input.read(text.data(), std::streamsize(bytes));
        if (!input) throw std::runtime_error("Profile input read failed");
        const auto parsed = Json::Parse(text);
        const Json& graph = parsed.Contains("result") ? parsed.At("result") : parsed;
        Snapshot prototype; prototype.m_designId = graph.At("designId").AsString(); prototype.m_topModules = {graph.At("canonicalId").AsString()};
        prototype.m_modules.emplace(prototype.m_topModules.front(), graph);
        SnapshotCatalog catalog(16, 1024 * 1024 * 1024);
        for (unsigned index = 0; index < 16; ++index) catalog.Publish(prototype);
        Provider provider(catalog);
        auto snapshot = catalog.Acquire();
        const Json params = Json::Object{{"designId", snapshot->m_designId}, {"revision", snapshot->m_revision}, {"moduleName", prototype.m_topModules.front()},
            {"occurrencePath", Json::Array{}}, {"includeLeafCells", true}};
        const Json request = Json::Object{{"jsonrpc", "2.0"}, {"id", "profile"}, {"method", "design.getModuleGraph"}, {"params", params}};
        const auto token = std::make_shared<std::atomic<bool>>(false);
        const auto wireRequest = request.Dump();
        std::vector<double> copyMs, dumpMs, releaseMs, handleMs, responseDumpMs, responseReleaseMs, encodedQueryMs, networkMs;
        std::size_t payload = 0;
        for (unsigned iteration = 0; iteration < 23; ++iteration) {
            auto start = Clock::now(); auto module = ScopedModule(*snapshot, params, token); const auto copying = Milliseconds(start);
            start = Clock::now(); auto encoded = module.Dump(); const auto encoding = Milliseconds(start); payload = encoded.size();
            start = Clock::now(); module = Json(); const auto releasing = Milliseconds(start);
            start = Clock::now(); auto response = provider.Handle(request); const auto handling = Milliseconds(start);
            start = Clock::now(); auto encodedResponse = response.Dump(); const auto responseEncoding = Milliseconds(start);
            if (encodedResponse.size() < payload) throw std::runtime_error("Profile RPC encoding was unexpectedly small");
            start = Clock::now(); response = Json(); const auto responseReleasing = Milliseconds(start);
            start = Clock::now(); auto directlyEncoded = provider.HandleEncoded(request); const auto encodedQuery = Milliseconds(start);
            if (directlyEncoded != encodedResponse) throw std::runtime_error("Encoded profile query changed the response");
            if (iteration >= 3) { copyMs.push_back(copying); dumpMs.push_back(encoding); releaseMs.push_back(releasing); handleMs.push_back(handling); responseDumpMs.push_back(responseEncoding); responseReleaseMs.push_back(responseReleasing); encodedQueryMs.push_back(encodedQuery); }
        }
        const std::string credential = "profile-" + std::to_string(Clock::now().time_since_epoch().count());
        LoopbackHttpServer server(provider, catalog, credential); const auto port = server.Start();
        for (unsigned iteration = 0; iteration < 23; ++iteration) {
            const auto start = Clock::now(); const auto response = HttpRoundtrip(port, credential, wireRequest); const auto elapsed = Milliseconds(start);
            if (response.size() < payload) throw std::runtime_error("Profile response was unexpectedly small");
            if (iteration >= 3) networkMs.push_back(elapsed);
        }
        server.Stop();
        const Json report = Json::Object{{"samples", 20}, {"retainedSnapshots", 16}, {"moduleBytes", std::uint64_t(payload)}, {"cells", std::uint64_t(graph.At("cells").AsArray().size())},
            {"scopeCopy", Summary(copyMs)}, {"moduleDump", Summary(dumpMs)}, {"moduleRelease", Summary(releaseMs)}, {"handle", Summary(handleMs)},
            {"rpcDump", Summary(responseDumpMs)}, {"rpcRelease", Summary(responseReleaseMs)}, {"encodedQuery", Summary(encodedQueryMs)}, {"httpRoundtrip", Summary(networkMs)},
            {"note", "Same real DTO, 3 warmups and 20 sequential samples per stage. HTTP includes request handling, encoding, socket I/O and client buffering; no client JSON parse. Stage timings are diagnostic, not fair Python/C++ acceptance."}};
        std::cout << report.Dump() << '\n'; return 0;
    } catch (const std::exception& error) { std::cerr << "QueryProfile failed: " << error.what() << '\n'; return 1; }
}
