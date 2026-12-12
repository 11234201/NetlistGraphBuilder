#include "LoopbackHttpServer.hpp"
#include "Provider.hpp"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <future>
#include <iostream>
#include <stdexcept>
#include <string>
#include <system_error>
#include <thread>
#include <utility>
#include <vector>

#include <arpa/inet.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <unistd.h>

namespace {

using Clock = std::chrono::steady_clock;
const std::string Token = "http-test-session-token-avoid-output";

void Check(bool condition, const char* message) {
    if (!condition) throw std::runtime_error(message);
}

class Socket {
public:
    int m_fd = -1;
    explicit Socket(std::uint16_t port) {
        m_fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
        if (m_fd < 0) throw std::runtime_error("Test socket creation failed");
        sockaddr_in address{};
        address.sin_family = AF_INET;
        address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        address.sin_port = htons(port);
        if (connect(m_fd, reinterpret_cast<sockaddr*>(&address), sizeof(address)) < 0) {
            close(m_fd);
            m_fd = -1;
            throw std::runtime_error("Test socket connection failed");
        }
    }
    ~Socket() { if (m_fd >= 0) close(m_fd); }
    Socket(const Socket&) = delete;
    Socket& operator=(const Socket&) = delete;
    void Send(const std::string& bytes) const {
        std::size_t written = 0;
        while (written < bytes.size()) {
            const auto count = send(m_fd, bytes.data() + written, bytes.size() - written, MSG_NOSIGNAL);
            if (count <= 0) throw std::runtime_error("Test socket write failed");
            written += static_cast<std::size_t>(count);
        }
    }
    std::string ReadUntil(const std::string& needle, int timeoutMs = 2000) const {
        const auto deadline = Clock::now() + std::chrono::milliseconds(timeoutMs);
        std::string text;
        while (Clock::now() < deadline) {
            pollfd descriptor{m_fd, POLLIN, 0};
            const int ready = poll(&descriptor, 1, 50);
            if (ready > 0) {
                char buffer[8192];
                const auto count = recv(m_fd, buffer, sizeof(buffer), 0);
                if (count <= 0) return text;
                text.append(buffer, static_cast<std::size_t>(count));
                if (!needle.empty() && text.find(needle) != std::string::npos) return text;
            }
        }
        throw std::runtime_error("Test socket read timed out");
    }
};

std::string Headers(const std::string& method, const std::string& path, const std::string& extras = "", bool authenticated = true) {
    return method + " " + path + " HTTP/1.1\r\nHost: 127.0.0.1\r\n" +
        (authenticated ? "Authorization: Bearer " + Token + "\r\n" : "") + extras + "\r\n";
}

std::string Post(const std::string& body) {
    return Headers("POST", "/rpc", "Content-Type: application/json\r\nContent-Length: " + std::to_string(body.size()) + "\r\n") + body;
}

std::string Exchange(std::uint16_t port, const std::string& bytes) {
    Socket client(port);
    client.Send(bytes);
    return client.ReadUntil("");
}

ngb::Snapshot Fixture() {
    ngb::Snapshot snapshot;
    snapshot.m_designId = "http-fixture";
    snapshot.m_topModules = {"top"};
    snapshot.m_modules.emplace("top", ngb::Json::Object{});
    return snapshot;
}

void CheckEncodingBudget() {
    ngb::SnapshotCatalog catalog;
    auto snapshot = Fixture();
    // A module can fit the JSON depth bound on its own while its JSON-RPC
    // envelope needs one additional level. Keep this fixture small; no large
    // allocation is needed to exercise the transport's encoding budget.
    ngb::Json signal = ngb::Json::Object{{"kind", "constant"}, {"bits", "0"}};
    for (int level = 0; level < 60; ++level) {
        signal = ngb::Json::Object{{"kind", "repeat"}, {"count", 1}, {"item", std::move(signal)}};
    }
    snapshot.m_modules.at("top") = ngb::Json::Object{{"canonicalId", "top"}, {"displayName", "top"}, {"escaped", false},
        {"occurrencePath", ngb::Json::Array{}}, {"parameterBinding", ngb::Json::Array{}}, {"ports", ngb::Json::Array{}},
        {"nets", ngb::Json::Array{}}, {"assigns", ngb::Json::Array{}}, {"diagnostics", ngb::Json::Array{}},
        {"cells", ngb::Json::Array{ngb::Json::Object{{"canonicalId", "cell"}, {"displayName", "cell"}, {"escaped", false},
            {"type", "BUF"}, {"isHinst", false}, {"moduleName", nullptr}, {"parameterBinding", ngb::Json::Array{}},
            {"pins", ngb::Json::Array{ngb::Json::Object{{"canonicalId", "A"}, {"displayName", "A"}, {"escaped", false},
                {"direction", "input"}, {"range", nullptr}}}}}}},
        {"connections", ngb::Json::Array{ngb::Json::Object{{"cellId", "cell"}, {"pinId", "A"}, {"signal", std::move(signal)}}}}};
    catalog.Publish(std::move(snapshot));
    ngb::Provider provider(catalog);
    ngb::LoopbackHttpServer server(provider, catalog, Token);
    std::atomic<bool> diagnosticValid{false};
    std::atomic<unsigned> diagnosticCount{0};
    const auto sink = [&](const ngb::Json& record, std::exception_ptr error) {
        diagnosticCount.fetch_add(1);
        bool originalEncoderError = false;
        try { if (error) std::rethrow_exception(error); }
        catch (const std::invalid_argument&) { originalEncoderError = true; }
        catch (...) {}
        diagnosticValid.store(error && record.At("level").AsString() == "warning" &&
            originalEncoderError && record.At("details").At("operation").AsString() == "provider.request" &&
            record.At("details").At("code").AsString() == "provider.response-budget" &&
            record.At("details").At("documentRevision").AsInt() == 1 &&
            record.Dump().find(Token) == std::string::npos);
        throw std::runtime_error("Broken diagnostic sink");
    };
    provider.SetDiagnosticSink(sink);
    server.SetDiagnosticSink(sink);
    const auto response = Exchange(server.Start(), Post("{\"jsonrpc\":\"2.0\",\"id\":\"budget-request\",\"method\":\"design.getModuleGraph\",\"params\":{\"designId\":\"http-fixture\",\"revision\":1,\"moduleName\":\"top\",\"occurrencePath\":[],\"includeLeafCells\":true}}"));
    Check(response.find("HTTP/1.1 200") == 0 && response.find("BUDGET_EXCEEDED") != std::string::npos &&
        response.find("budget-request") != std::string::npos, "Response encoding limit must preserve the RPC ID in a budget error");
    Check(diagnosticCount.load() == 1, "Encoding failure has exactly one owner diagnostic");
    Check(diagnosticValid.load(), "Encoding diagnostic must preserve original exception, classification and revision");
    server.Stop();
}

void CheckListenerFailure() {
    ngb::SnapshotCatalog catalog;
    catalog.Publish(Fixture());
    ngb::Provider provider(catalog);
    std::atomic<int> diagnostics{0};
    std::atomic<bool> diagnosticValid{false};
    std::exception_ptr listenerFailure;
    std::promise<void> connectFinished;
    auto connected = connectFinished.get_future();
    ngb::LoopbackHttpServer server(provider, catalog, Token);
    server.SetDiagnosticSink([&](const ngb::Json& record, std::exception_ptr error) {
        ++diagnostics;
        // The listener has exhausted the process descriptor table. Preserve
        // the exception here and inspect it after restoring descriptors and
        // joining that thread, when sanitizer type checks can read procfs.
        listenerFailure = error;
        // Shutdown of a failed listener can reset its pending peer before
        // connect() returns. Let the client finish entering the backlog first.
        diagnosticValid.store(connected.wait_for(std::chrono::seconds(2)) == std::future_status::ready &&
            record.At("details").At("operation").AsString() == "provider.http.accept" &&
            record.At("details").At("code").AsString() == "provider.listener-failed" &&
            record.At("details").At("error").Contains("name") && record.Dump().find(Token) == std::string::npos);
        throw std::runtime_error("Broken diagnostic sink");
    });
    const auto port = server.Start();
    const int pending = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    Check(pending >= 0, "Fault injection socket must be available");
    struct Resources {
        rlimit m_original{};
        std::vector<int> m_descriptors;
        int m_pending;
        bool m_changed = false;
        explicit Resources(int pendingSocket) : m_pending(pendingSocket) {
            if (getrlimit(RLIMIT_NOFILE, &m_original) != 0) throw std::runtime_error("Cannot inspect descriptor budget");
        }
        void Restore() {
            for (const int descriptor : m_descriptors) close(descriptor);
            m_descriptors.clear();
            if (m_changed) {
                static_cast<void>(setrlimit(RLIMIT_NOFILE, &m_original));
                m_changed = false;
            }
        }
        ~Resources() { Restore(); close(m_pending); }
    } resources(pending);
    rlimit reduced = resources.m_original;
    reduced.rlim_cur = std::min<rlim_t>(reduced.rlim_cur, 64);
    Check(setrlimit(RLIMIT_NOFILE, &reduced) == 0, "Cannot install bounded listener fault injection");
    resources.m_changed = true;
    for (int index = 0; index < 64; ++index) {
        const int descriptor = open("/dev/null", O_RDONLY | O_CLOEXEC);
        if (descriptor < 0) break;
        resources.m_descriptors.push_back(descriptor);
    }
    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(port);
    const auto deadline = Clock::now() + std::chrono::seconds(2);
    const auto result = connect(pending, reinterpret_cast<sockaddr*>(&address), sizeof(address));
    const auto connectionError = errno;
    connectFinished.set_value();
    if (result != 0) {
        resources.Restore();
        throw std::system_error(connectionError, std::generic_category(), "Fault injection connection must enter the listener backlog");
    }
    while (server.Port() != 0 && Clock::now() < deadline) std::this_thread::sleep_for(std::chrono::milliseconds(10));
    resources.Restore();
    Check(server.Port() == 0, "Listener failure must clear running status");
    server.Stop();
    Check(diagnostics.load() == 1 && diagnosticValid.load() && listenerFailure, "Listener failure must log the original exception once and survive a failing sink");
    try { std::rethrow_exception(listenerFailure); }
    catch (const std::runtime_error& original) {
        Check(std::string(original.what()) == "Provider connection accept failed", "Listener diagnostic preserves the accept exception");
    }
}

void Run() {
    ngb::SnapshotCatalog catalog;
    catalog.Publish(Fixture());
    ngb::Provider provider(catalog);
    bool invalidTokenRejected = false;
    try { ngb::LoopbackHttpServer invalid(provider, catalog, "short"); }
    catch (const std::invalid_argument&) { invalidTokenRejected = true; }
    Check(invalidTokenRejected, "Short token must be rejected");
    invalidTokenRejected = false;
    try { ngb::LoopbackHttpServer invalid(provider, catalog, Token + "\r\nInjected: value"); }
    catch (const std::invalid_argument&) { invalidTokenRejected = true; }
    Check(invalidTokenRejected, "Header injection in environment token must be rejected");

    ngb::LoopbackHttpServer server(provider, catalog, Token);
    std::atomic<int> diagnostics{0};
    server.SetDiagnosticSink([&](const ngb::Json&, std::exception_ptr) { ++diagnostics; throw std::runtime_error("Broken diagnostic sink"); });
    const auto port = server.Start();
    Check(port != 0 && server.Port() == port && server.Start() == port, "Server start must provide one ephemeral port");
    server.PublishRevision(1);
    Check(Exchange(port, Headers("GET", "/events", "", false)).find("HTTP/1.1 401") == 0, "Missing credentials must be HTTP 401");
    Check(Exchange(port, Headers("GET", "/events", "Authorization: Bearer wrong-credentials\r\n", false)).find("HTTP/1.1 401") == 0,
        "Wrong credentials must be HTTP 401");
    const auto capabilities = Exchange(port, Post("{\"jsonrpc\":\"2.0\",\"id\":\"capability\",\"method\":\"provider.getCapabilities\",\"params\":{}}"));
    Check(capabilities.find("HTTP/1.1 200") == 0 && capabilities.find("ngb-provider/1.0") != std::string::npos,
        "Authenticated RPC must return provider capabilities");
    Check(capabilities.find(Token) == std::string::npos, "Response must not contain credentials");
    const auto malformed = Exchange(port, Post("{invalid-json"));
    Check(malformed.find("-32700") != std::string::npos && malformed.find("invalid-json") == std::string::npos,
        "Invalid JSON must return a sanitized JSON-RPC parse error");
    Check(Exchange(port, Headers("POST", "/rpc", "Content-Type: application/json\r\nContent-Length: 0\r\nContent-Length: 0\r\n")).find("HTTP/1.1 400") == 0,
        "Duplicate content lengths must be rejected");
    Check(Exchange(port, Headers("POST", "/rpc", "Transfer-Encoding: chunked\r\n")).find("HTTP/1.1 400") == 0,
        "Transfer-encoding must be rejected");
    Check(Exchange(port, Headers("POST", "/rpc", "Content-Type: application/json\r\nContent-Length: 1048577\r\n")).find("HTTP/1.1 413") == 0,
        "Oversize request must be rejected before reading its body");
    Check(Exchange(port, Headers("POST", "/rpc", "Content-Type: text/plain\r\nContent-Length: 0\r\n")).find("HTTP/1.1 415") == 0,
        "Non-JSON RPC must be rejected");
    Check(Exchange(port, Headers("GET", "/events", "Last-Event-ID: 2\r\n")).find("HTTP/1.1 400") == 0,
        "Future SSE cursor must be rejected");
    Check(Exchange(port, Headers("GET", "/events", "Last-Event-ID: -1\r\n")).find("HTTP/1.1 400") == 0,
        "Invalid SSE cursor must be rejected");
    Check(Exchange(port, Headers("GET", "/events", "Content-Length: 1\r\n")).find("HTTP/1.1 400") == 0,
        "Events endpoint must reject request bodies");
    Check(Exchange(port, Headers("GET", "/events", "X-Long: " + std::string(17000, 'x') + "\r\n")).find("HTTP/1.1 431") == 0,
        "Oversize headers must be rejected");
    Check(Exchange(port, Headers("POST", "/rpc", "Content-Type: application/json\r\nContent-Length: 2\r\n") + "{}EXTRA").find("HTTP/1.1 400") == 0,
        "Pipelined trailing bytes must be rejected");

    const auto secondRevision = catalog.Publish(Fixture());
    server.PublishRevision(secondRevision);
    Socket stream(port);
    stream.Send(Headers("GET", "/events", "Last-Event-ID: 1\r\n"));
    const auto replay = stream.ReadUntil("\n\n");
    Check(replay.find("HTTP/1.1 200") == 0 && replay.find("event: revision.changed") != std::string::npos &&
        replay.find("id: 2\n") != std::string::npos && replay.find("id: 1\n") == std::string::npos,
        "SSE reconnect must replay only events after Last-Event-ID");
    Check(replay.find(Token) == std::string::npos, "SSE must not contain credentials");
    const auto thirdRevision = catalog.Publish(Fixture());
    server.PublishRevision(thirdRevision);
    Check(stream.ReadUntil("\n\n").find("id: 3\n") != std::string::npos, "Open SSE stream must receive new revisions");

    // Finished workers must be reaped rather than retained per request.
    for (int index = 0; index < 70; ++index) {
        Check(Exchange(port, Post("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"design.getInfo\",\"params\":{}}" )).find("HTTP/1.1 200") == 0,
            "Successive RPC requests must not exhaust worker capacity");
    }
    std::atomic<int> parallelFailures{0};
    std::vector<std::thread> requests;
    for (int index = 0; index < 50; ++index) {
        requests.emplace_back([&] {
            try {
                const auto response = Exchange(port, Post("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"design.getInfo\",\"params\":{}}"));
                if (response.find("HTTP/1.1 200") != 0 && response.find("HTTP/1.1 503") != 0) ++parallelFailures;
            } catch (...) { ++parallelFailures; }
        });
    }
    for (auto& request : requests) request.join();
    Check(parallelFailures.load() == 0, "Concurrent capacity must produce valid responses or HTTP 503");

    for (int index = 0; index < 130; ++index) server.PublishRevision(catalog.Publish(Fixture()));
    Check(Exchange(port, Headers("GET", "/events", "Last-Event-ID: 1\r\n")).find("HTTP/1.1 409") == 0,
        "SSE replay gap must explicitly reject an expired cursor");
    Check(diagnostics.load() == 0, "Expected malformed, unauthorized and capacity requests must not produce error-log noise");
    Socket slowClient(port);
    slowClient.Send("POST /rpc HTTP/1.1\r\nHost: 127.0.0.1\r\n");
    const auto beforeStop = Clock::now();
    server.Stop();
    server.Stop();
    Check(server.Port() == 0, "Stopped server must clear its port");
    Check(Clock::now() - beforeStop < std::chrono::seconds(1), "Stop must interrupt slow requests and SSE without waiting for timeouts");
    CheckEncodingBudget();
    CheckListenerFailure();
}

} // namespace

int main() {
    try {
        Run();
        std::cout << "HTTP tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "HTTP test failed: " << error.what() << '\n';
        return 1;
    }
}
