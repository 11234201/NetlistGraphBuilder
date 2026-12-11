#include "LoopbackHttpServer.hpp"

#include "Provider.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <cctype>
#include <deque>
#include <limits>
#include <map>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <utility>
#include <vector>

#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

namespace ngb {
namespace {

using Clock = std::chrono::steady_clock;
constexpr std::size_t MaxHeaders = 16U * 1024U;
constexpr std::size_t MaxRequestBody = 1024U * 1024U;
constexpr std::size_t MaxResponseBody = 32U * 1024U * 1024U;
constexpr std::size_t MaxClients = 32;
constexpr std::size_t MaxEventClients = 8;
constexpr std::size_t MaxEvents = 128;
constexpr auto RequestTimeout = std::chrono::seconds(5);
constexpr auto WriteTimeout = std::chrono::seconds(5);

class HttpError : public std::runtime_error {
public:
    int m_status;
    HttpError(int status, const char* message) : std::runtime_error(message), m_status(status) {}
};

std::string Lower(std::string value) {
    for (char& ch : value) ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
    return value;
}

std::string Trim(const std::string& value) {
    const auto first = value.find_first_not_of(" \t");
    if (first == std::string::npos) return {};
    return value.substr(first, value.find_last_not_of(" \t") - first + 1);
}

bool ConstantTimeEqual(const std::string& left, const std::string& right) {
    // Both strings are bounded by MaxHeaders. Never exit on a differing byte.
    std::size_t difference = left.size() ^ right.size();
    const auto count = std::max(left.size(), right.size());
    for (std::size_t index = 0; index < count; ++index) {
        const auto lhs = index < left.size() ? static_cast<unsigned char>(left[index]) : 0U;
        const auto rhs = index < right.size() ? static_cast<unsigned char>(right[index]) : 0U;
        difference |= lhs ^ rhs;
    }
    return difference == 0;
}

std::uint64_t Decimal(const std::string& text, std::uint64_t maximum) {
    if (text.empty() || text.size() > 16) throw HttpError(400, "Invalid decimal header");
    std::uint64_t value = 0;
    for (const char digit : text) {
        if (digit < '0' || digit > '9') throw HttpError(400, "Invalid decimal header");
        const auto next = static_cast<unsigned>(digit - '0');
        if (value > maximum / 10 || (value == maximum / 10 && next > maximum % 10)) {
            throw HttpError(400, "Invalid decimal header");
        }
        value = value * 10 + next;
    }
    return value;
}

const char* Reason(int status) {
    switch (status) {
    case 200: return "OK";
    case 400: return "Bad Request";
    case 401: return "Unauthorized";
    case 404: return "Not Found";
    case 408: return "Request Timeout";
    case 409: return "Conflict";
    case 413: return "Payload Too Large";
    case 415: return "Unsupported Media Type";
    case 431: return "Request Header Fields Too Large";
    case 503: return "Service Unavailable";
    default: return "Internal Server Error";
    }
}

bool SetNonblocking(int socket) {
    const int flags = fcntl(socket, F_GETFL, 0);
    return flags >= 0 && fcntl(socket, F_SETFL, flags | O_NONBLOCK) == 0;
}

struct Request {
    std::string m_method;
    std::string m_path;
    std::map<std::string, std::string> m_headers;
    std::string m_body;
};

} // namespace

class LoopbackHttpServer::Impl {
public:
    Impl(Provider& provider, SnapshotCatalog& catalog, std::string token)
        : provider_(provider), catalog_(catalog), token_(std::move(token)) {
        // HTTP header injection is rejected at the environment/transport boundary.
        if (token_.size() < 16 || token_.size() > 4096 ||
            std::any_of(token_.begin(), token_.end(), [](unsigned char ch) { return ch <= 32 || ch >= 127; })) {
            throw std::invalid_argument("Provider token must contain 16..4096 visible ASCII characters");
        }
    }

    ~Impl() { Stop(); }

    std::uint16_t Start() {
        std::lock_guard<std::mutex> lifecycleLock(lifecycleMutex_);
        if (running_.load()) return port_.load();
        // A stopped session has no resumable event identity. A fresh server
        // object is required; this avoids reusing IDs after subscribers reconnect.
        if (started_) throw std::logic_error("A stopped provider server cannot be restarted");
        const int listener = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
        if (listener < 0) throw std::runtime_error("Provider socket creation failed");
        sockaddr_in address{};
        address.sin_family = AF_INET;
        address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        address.sin_port = 0;
        socklen_t addressSize = sizeof(address);
        if (!SetNonblocking(listener) || bind(listener, reinterpret_cast<sockaddr*>(&address), sizeof(address)) < 0 ||
            listen(listener, static_cast<int>(MaxClients)) < 0 ||
            getsockname(listener, reinterpret_cast<sockaddr*>(&address), &addressSize) < 0) {
            close(listener);
            throw std::runtime_error("Provider loopback listener setup failed");
        }
        listener_ = listener;
        port_.store(ntohs(address.sin_port));
        running_.store(true);
        try {
            acceptThread_ = std::thread([this] { AcceptLoop(); });
            started_ = true;
        } catch (...) {
            running_.store(false);
            close(listener_);
            listener_ = -1;
            port_.store(0);
            throw;
        }
        return port_.load();
    }

    void Stop() {
        std::lock_guard<std::mutex> lifecycleLock(lifecycleMutex_);
        running_.store(false);
        // A listener failure also clears running_. Its joinable thread and
        // listener still need cleanup, even though no requests can be accepted.
        if (listener_ < 0 && !acceptThread_.joinable()) return;
        provider_.CancelAll();
        if (listener_ >= 0) shutdown(listener_, SHUT_RDWR);
        // AcceptLoop owns the bounded client collection and shuts down each
        // socket before joining its worker. No detached threads outlive us.
        if (acceptThread_.joinable()) acceptThread_.join();
        if (listener_ >= 0) close(listener_);
        listener_ = -1;
        port_.store(0);
    }

    std::uint16_t Port() const { return port_.load(); }

    void PublishRevision(std::uint64_t revision) {
        // Acquire and serialize outside the event mutex. This method receives
        // immutable data only and can be called from the host's publish command.
        const auto snapshot = catalog_.Acquire(revision);
        std::lock_guard<std::mutex> eventLock(eventMutex_);
        if (revision <= lastRevision_) throw std::logic_error("Revision events must be monotonic");
        if (nextEventId_ >= 9007199254740991ULL) throw std::overflow_error("Provider event sequence exhausted");
        const auto eventId = ++nextEventId_;
        const Json event(Json::Object{{"type", "revision.changed"}, {"eventId", static_cast<std::int64_t>(eventId)},
            {"designId", snapshot->m_designId}, {"newRevision", static_cast<std::int64_t>(revision)},
            {"changeSummary", "Immutable design snapshot published"}});
        events_.push_back(Event{eventId, event.Dump()});
        if (events_.size() > MaxEvents) events_.pop_front();
        lastRevision_ = revision;
    }

    void SetDiagnosticSink(DiagnosticSink sink) {
        std::lock_guard<std::mutex> lifecycleLock(lifecycleMutex_);
        if (running_.load()) throw std::logic_error("Install diagnostics before starting the server");
        diagnosticSink_ = std::move(sink);
    }

private:
    struct Client {
        std::mutex m_mutex;
        int m_socket;
        std::atomic<bool> m_done{false};
        explicit Client(int socket) : m_socket(socket) {}
        void Shutdown() {
            std::lock_guard<std::mutex> socketLock(m_mutex);
            if (m_socket >= 0) shutdown(m_socket, SHUT_RDWR);
        }
        void Close() {
            std::lock_guard<std::mutex> socketLock(m_mutex);
            if (m_socket >= 0) close(m_socket);
            m_socket = -1;
            m_done.store(true);
        }
    };

    struct Worker {
        std::shared_ptr<Client> m_client;
        std::thread m_thread;
    };

    struct Event {
        std::uint64_t m_id;
        std::string m_json;
    };

    void Report(const char* operation, const char* code, std::exception_ptr error = {}, const char* level = "error") noexcept {
        if (!diagnosticSink_) return;
        try {
            const Json record(Json::Object{{"level", level}, {"phase", "provider"},
                {"message", "Provider transport operation failed"},
                {"details", Json::Object{{"operation", operation}, {"code", code},
                    {"documentRevision", static_cast<std::int64_t>(catalog_.CurrentRevision())},
                    {"outcome", "Published snapshots preserved"},
                    {"error", Json::Object{{"name", "TransportError"}, {"message", "Provider transport operation failed"}}}}}});
            diagnosticSink_(record, error);
        } catch (...) {
            // A broken log sink must never mask transport or shutdown outcomes.
        }
    }

    bool Wait(int clientSocket, short events, Clock::time_point deadline) const {
        while (running_.load() && Clock::now() < deadline) {
            pollfd descriptor{clientSocket, events, 0};
            const int result = poll(&descriptor, 1, 50);
            if (result > 0) return (descriptor.revents & events) != 0;
            if (result < 0 && errno != EINTR) return false;
        }
        return false;
    }

    bool Send(int clientSocket, const std::string& text) const {
        const auto deadline = Clock::now() + WriteTimeout;
        std::size_t sent = 0;
        while (sent < text.size() && Wait(clientSocket, POLLOUT, deadline)) {
            const auto count = send(clientSocket, text.data() + sent, text.size() - sent, MSG_NOSIGNAL);
            if (count > 0) sent += static_cast<std::size_t>(count);
            else if (count < 0 && errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) break;
            else if (count == 0) break;
        }
        return sent == text.size();
    }

    bool Respond(int clientSocket, int status, const std::string& body) const {
        const std::string head = std::string("HTTP/1.1 ") + std::to_string(status) + " " + Reason(status) +
            "\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: " +
            std::to_string(body.size()) + "\r\n\r\n";
        return Send(clientSocket, head) && Send(clientSocket, body);
    }

    bool ReceiveMore(int clientSocket, std::string& text, Clock::time_point deadline) const {
        std::array<char, 4096> buffer{};
        while (Wait(clientSocket, POLLIN, deadline)) {
            const auto count = recv(clientSocket, buffer.data(), buffer.size(), 0);
            if (count > 0) {
                text.append(buffer.data(), static_cast<std::size_t>(count));
                return true;
            }
            if (count == 0) return false;
            if (errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) return false;
        }
        return false;
    }

    Request ReadRequest(int clientSocket) const {
        const auto deadline = Clock::now() + RequestTimeout;
        std::string bytes;
        auto headerEnd = std::string::npos;
        while ((headerEnd = bytes.find("\r\n\r\n")) == std::string::npos) {
            if (bytes.size() > MaxHeaders) throw HttpError(431, "Request headers exceed budget");
            if (!ReceiveMore(clientSocket, bytes, deadline)) throw HttpError(408, "Request incomplete or timed out");
        }
        if (headerEnd + 4 > MaxHeaders) throw HttpError(431, "Request headers exceed budget");
        const auto firstEnd = bytes.find("\r\n");
        const auto line = bytes.substr(0, firstEnd);
        const auto firstSpace = line.find(' ');
        const auto secondSpace = firstSpace == std::string::npos ? std::string::npos : line.find(' ', firstSpace + 1);
        if (firstSpace == std::string::npos || secondSpace == std::string::npos ||
            line.substr(secondSpace + 1) != "HTTP/1.1") throw HttpError(400, "Invalid HTTP request line");
        Request request;
        request.m_method = line.substr(0, firstSpace);
        request.m_path = line.substr(firstSpace + 1, secondSpace - firstSpace - 1);
        std::size_t position = firstEnd + 2;
        while (position < headerEnd) {
            const auto end = bytes.find("\r\n", position);
            if (end == std::string::npos || end > headerEnd) throw HttpError(400, "Invalid HTTP headers");
            const auto field = bytes.substr(position, end - position);
            const auto colon = field.find(':');
            if (colon == std::string::npos || colon == 0 ||
                !std::all_of(field.begin(), field.begin() + static_cast<std::ptrdiff_t>(colon), [](unsigned char ch) {
                    return std::isalnum(ch) || ch == '-' || ch == '_';
                })) throw HttpError(400, "Invalid HTTP header name");
            auto key = Lower(field.substr(0, colon));
            auto value = Trim(field.substr(colon + 1));
            if (std::any_of(value.begin(), value.end(), [](unsigned char ch) { return (ch < 32 && ch != '\t') || ch == 127; }) ||
                !request.m_headers.emplace(std::move(key), std::move(value)).second) {
                throw HttpError(400, "Invalid or duplicate HTTP header");
            }
            position = end + 2;
        }
        if (!request.m_headers.count("host") || request.m_headers.count("transfer-encoding") ||
            request.m_headers.count("expect")) throw HttpError(400, "Unsupported HTTP framing");
        const auto authorization = request.m_headers.find("authorization");
        if (authorization == request.m_headers.end() || !ConstantTimeEqual(authorization->second, "Bearer " + token_)) {
            throw HttpError(401, "Provider authorization required");
        }
        const auto lengthHeader = request.m_headers.find("content-length");
        const auto length = lengthHeader == request.m_headers.end() ? 0 : Decimal(lengthHeader->second, 9007199254740991ULL);
        if (length > MaxRequestBody) throw HttpError(413, "RPC request exceeds budget");
        if (request.m_method == "POST" && request.m_path == "/rpc") {
            if (lengthHeader == request.m_headers.end()) throw HttpError(400, "Content length required");
            const auto type = request.m_headers.find("content-type");
            if (type == request.m_headers.end() || Lower(Trim(type->second.substr(0, type->second.find(';')))) != "application/json") {
                throw HttpError(415, "RPC requires JSON content type");
            }
        } else if (request.m_method != "GET" || request.m_path != "/events") {
            throw HttpError(404, "Unknown provider endpoint");
        } else if (length != 0) throw HttpError(400, "Events do not accept request bodies");
        request.m_body = bytes.substr(headerEnd + 4);
        if (request.m_body.size() > length) throw HttpError(400, "Unexpected bytes after request");
        while (request.m_body.size() < length) {
            if (!ReceiveMore(clientSocket, request.m_body, deadline)) throw HttpError(408, "Request incomplete or timed out");
            if (request.m_body.size() > length) throw HttpError(400, "Unexpected bytes after request");
        }
        return request;
    }

    void Events(int clientSocket, const Request& request, bool& responseStarted) {
        const auto header = request.m_headers.find("last-event-id");
        auto cursor = header == request.m_headers.end() ? 0 : Decimal(header->second, 9007199254740991ULL);
        {
            std::lock_guard<std::mutex> eventLock(eventMutex_);
            if (cursor > nextEventId_) throw HttpError(400, "Event cursor is in the future");
            if (!events_.empty() && cursor != 0 && cursor < events_.front().m_id - 1) {
                throw HttpError(409, "Event replay window expired; refresh the design baseline");
            }
            if (eventClients_ >= MaxEventClients) throw HttpError(503, "Event connection capacity reached");
            ++eventClients_;
            // A fresh subscription starts at the retained baseline; a resumed
            // subscription must prove its cursor is inside the replay window.
            if (cursor == 0 && !events_.empty()) cursor = events_.front().m_id - 1;
        }
        struct EventSlot {
            Impl* m_owner;
            ~EventSlot() {
                std::lock_guard<std::mutex> eventLock(m_owner->eventMutex_);
                --m_owner->eventClients_;
            }
        } slot{this};
        responseStarted = true;
        if (!Send(clientSocket, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n")) return;
        std::size_t sentBytes = 0;
        auto lastHeartbeat = Clock::now();
        while (running_.load()) {
            std::vector<Event> pending;
            {
                std::lock_guard<std::mutex> eventLock(eventMutex_);
                if (!events_.empty() && cursor < events_.front().m_id - 1) {
                    // Closing makes the resumable transport retry; that retry
                    // receives HTTP 409 instead of silently skipping revisions.
                    return;
                }
                for (const auto& event : events_) if (event.m_id > cursor) pending.push_back(event);
            }
            for (const auto& event : pending) {
                const auto frame = "id: " + std::to_string(event.m_id) + "\nevent: revision.changed\ndata: " + event.m_json + "\n\n";
                if (frame.size() > MaxResponseBody - sentBytes || !Send(clientSocket, frame)) return;
                sentBytes += frame.size();
                cursor = event.m_id;
            }
            if (Clock::now() - lastHeartbeat >= std::chrono::seconds(1)) {
                const std::string heartbeat = ": keepalive\n\n";
                if (heartbeat.size() > MaxResponseBody - sentBytes || !Send(clientSocket, heartbeat)) return;
                sentBytes += heartbeat.size();
                lastHeartbeat = Clock::now();
            }
            pollfd descriptor{clientSocket, POLLIN, 0};
            const int ready = poll(&descriptor, 1, 50);
            if (ready > 0) {
                // This is a one-request connection. Incoming data or EOF ends
                // the stream; pipelined input never becomes another RPC.
                char byte = 0;
                if (descriptor.revents & (POLLERR | POLLHUP | POLLNVAL) || recv(clientSocket, &byte, 1, MSG_PEEK) != -1) return;
            } else if (ready < 0 && errno != EINTR) return;
        }
    }

    void HandleClient(const std::shared_ptr<Client>& client) noexcept {
        const int clientSocket = client->m_socket;
        bool responseStarted = false;
        try {
            const auto request = ReadRequest(clientSocket);
            if (request.m_path == "/events") {
                Events(clientSocket, request, responseStarted);
            } else {
                Json parsed;
                bool validJson = true;
                try {
                    parsed = Json::Parse(request.m_body);
                } catch (const std::invalid_argument&) {
                    // JSON syntax errors have a valid JSON-RPC parse-error
                    // response. No raw request content enters the diagnostic.
                    validJson = false;
                }
                const bool cancellation = validJson && parsed.Contains("method") && parsed.At("method").IsString() &&
                    parsed.At("method").AsString() == "design.cancelRequest";
                bool computationSlot = false;
                if (validJson && !cancellation) {
                    // Keep capacity for cancellation alongside eight SSE
                    // streams and 23 concurrent ordinary computations.
                    if (activeComputations_.fetch_add(1) >= MaxClients - MaxEventClients - 1) {
                        activeComputations_.fetch_sub(1);
                        throw HttpError(503, "RPC computation capacity reached");
                    }
                    computationSlot = true;
                }
                struct ComputationSlot {
                    std::atomic<std::size_t>* m_count;
                    ~ComputationSlot() { if (m_count) m_count->fetch_sub(1); }
                } computation{computationSlot ? &activeComputations_ : nullptr};
                // This defensive transport fallback only carries a bounded,
                // valid ID. The Provider remains the request/encoding owner.
                Json responseId = nullptr;
                if (validJson && parsed.Contains("id")) {
                    const auto& id = parsed.At("id");
                    if ((id.IsInt() && id.AsInt() > 0) ||
                        (id.IsString() && !id.AsString().empty() && Json::TextLength(id.AsString()) <= 256)) responseId = id;
                }
                std::string body;
                try {
                    body = validJson ? provider_.HandleEncoded(parsed) : Json(Json::Object{{"jsonrpc", "2.0"}, {"id", nullptr},
                        {"error", Json::Object{{"code", -32700}, {"message", "Invalid JSON request"}}}}).Dump();
                } catch (const std::invalid_argument&) {
                    Report("provider.http.encode", "provider.response-budget", std::current_exception(), "warning");
                    body = Json(Json::Object{{"jsonrpc", "2.0"},
                        {"id", responseId},
                        {"error", Json::Object{{"code", -32007}, {"message", "Response cannot be encoded within transport bounds"},
                            {"data", Json::Object{{"code", "BUDGET_EXCEEDED"}}}}}}).Dump();
                }
                responseStarted = true;
                if (body.size() > MaxResponseBody) {
                    Respond(clientSocket, 200, Json(Json::Object{{"jsonrpc", "2.0"},
                        {"id", responseId},
                        {"error", Json::Object{{"code", -32007}, {"message", "Response exceeds transport budget"},
                            {"data", Json::Object{{"code", "BUDGET_EXCEEDED"}}}}}}).Dump());
                } else Respond(clientSocket, 200, body);
            }
        } catch (const HttpError& error) {
            // Expected authentication, framing, capacity and timeout outcomes
            // carry fixed public text and do not produce error-log noise.
            if (!responseStarted) Respond(clientSocket, error.m_status, Json(Json::Object{{"error", error.what()}}).Dump());
        } catch (...) {
            Report("provider.http.request", "provider.http-failed", std::current_exception());
            if (!responseStarted) Respond(clientSocket, 500, "{\"error\":\"Provider transport failed\"}");
        }
        client->Close();
    }

    void Reap() {
        for (auto iterator = workers_.begin(); iterator != workers_.end();) {
            if (iterator->m_client->m_done.load()) {
                if (iterator->m_thread.joinable()) iterator->m_thread.join();
                iterator = workers_.erase(iterator);
            } else ++iterator;
        }
    }

    void AcceptLoop() noexcept {
        try {
            while (running_.load()) {
                Reap();
                pollfd descriptor{listener_, POLLIN, 0};
                const int ready = poll(&descriptor, 1, 50);
                if (ready < 0) {
                    if (errno == EINTR) continue;
                    throw std::runtime_error("Provider listener polling failed");
                }
                if (ready == 0 || !running_.load()) continue;
                sockaddr_in peer{};
                socklen_t peerSize = sizeof(peer);
                const int clientSocket = accept4(listener_, reinterpret_cast<sockaddr*>(&peer), &peerSize, SOCK_CLOEXEC | SOCK_NONBLOCK);
                if (clientSocket < 0) {
                    if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) continue;
                    throw std::runtime_error("Provider connection accept failed");
                }
                if (ntohl(peer.sin_addr.s_addr) != INADDR_LOOPBACK || workers_.size() >= MaxClients) {
                    // Never block the accept loop behind a rejected client.
                    const char rejection[] = "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
                    static_cast<void>(send(clientSocket, rejection, sizeof(rejection) - 1, MSG_NOSIGNAL));
                    close(clientSocket);
                    continue;
                }
                std::shared_ptr<Client> client;
                try {
                    client = std::make_shared<Client>(clientSocket);
                    workers_.push_back(Worker{client, {}});
                    workers_.back().m_thread = std::thread([this, client] { HandleClient(client); });
                } catch (...) {
                    if (client) client->Close();
                    else close(clientSocket);
                    if (!workers_.empty() && workers_.back().m_client == client && !workers_.back().m_thread.joinable()) workers_.pop_back();
                    Report("provider.http.accept", "provider.worker-start-failed", std::current_exception());
                }
            }
        } catch (...) {
            Report("provider.http.accept", "provider.listener-failed", std::current_exception());
            running_.store(false);
            port_.store(0);
            // Stop still owns and joins this thread when running_ is false.
            // Shutdown rejects new connections without racing ownership of the
            // descriptor with Stop, which closes it after joining us.
            shutdown(listener_, SHUT_RDWR);
            provider_.CancelAll();
        }
        for (auto& worker : workers_) worker.m_client->Shutdown();
        for (auto& worker : workers_) if (worker.m_thread.joinable()) worker.m_thread.join();
        workers_.clear();
    }

    Provider& provider_;
    SnapshotCatalog& catalog_;
    std::string token_;
    mutable std::mutex lifecycleMutex_;
    std::atomic<bool> running_{false};
    std::atomic<std::uint16_t> port_{0};
    bool started_ = false;
    int listener_ = -1;
    std::thread acceptThread_;
    std::vector<Worker> workers_;
    std::mutex eventMutex_;
    std::deque<Event> events_;
    std::uint64_t nextEventId_ = 0;
    std::uint64_t lastRevision_ = 0;
    std::size_t eventClients_ = 0;
    std::atomic<std::size_t> activeComputations_{0};
    DiagnosticSink diagnosticSink_;
};

LoopbackHttpServer::LoopbackHttpServer(Provider& provider, SnapshotCatalog& catalog, std::string token)
    : impl_(std::make_unique<Impl>(provider, catalog, std::move(token))) {}
LoopbackHttpServer::~LoopbackHttpServer() = default;
std::uint16_t LoopbackHttpServer::Start() { return impl_->Start(); }
void LoopbackHttpServer::Stop() { impl_->Stop(); }
std::uint16_t LoopbackHttpServer::Port() const { return impl_->Port(); }
void LoopbackHttpServer::PublishRevision(std::uint64_t revision) { impl_->PublishRevision(revision); }
void LoopbackHttpServer::SetDiagnosticSink(DiagnosticSink sink) { impl_->SetDiagnosticSink(std::move(sink)); }

} // namespace ngb
