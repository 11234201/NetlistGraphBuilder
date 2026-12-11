#pragma once
#include "WorkbenchFiles.h"
#include "HttpRepresentation.h"
#include <arpa/inet.h>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <cstring>
#include <functional>
#include <limits>
#include <map>
#include <mutex>
#include <poll.h>
#include <sys/socket.h>

namespace ngb {
struct ProviderProxyError : WorkbenchError {
    int m_errorNumber, m_httpStatus;
    ProviderProxyError(std::string code, std::string message, int errorNumber = 0, int httpStatus = 0)
        : WorkbenchError(std::move(code),std::move(message)), m_errorNumber(errorNumber), m_httpStatus(httpStatus) {}
};
struct ProviderEndpoint {
    bool m_enabled = false, m_ipv6 = false;
    int m_port = 0;
    std::string m_host;
    static ProviderEndpoint Parse(const std::string &value) {
        ProviderEndpoint endpoint;
        if (value.empty()) return endpoint;
        const std::string ipv4 = "http://127.0.0.1:", ipv6 = "http://[::1]:";
        size_t begin;
        if (value.rfind(ipv4,0) == 0) { begin = ipv4.size(); endpoint.m_host = "127.0.0.1"; }
        else if (value.rfind(ipv6,0) == 0) { begin = ipv6.size(); endpoint.m_host = "[::1]"; endpoint.m_ipv6 = true; }
        else throw ProviderProxyError("provider.invalid-endpoint","Provider requires an explicit loopback HTTP address and port");
        const auto port = value.substr(begin);
        if (port.empty() || port.size() > 5 || port[0] == '0' || port.find_first_not_of("0123456789") != std::string::npos)
            throw ProviderProxyError("provider.invalid-endpoint","Invalid provider port or URL components");
        endpoint.m_port = std::stoi(port);
        if (endpoint.m_port > 65535) throw ProviderProxyError("provider.invalid-endpoint","Invalid provider port");
        endpoint.m_enabled = true;
        return endpoint;
    }
};
struct ProviderProxyPolicy {
    size_t m_maxRequestBytes = 32 * 1024 * 1024, m_maxResponseBytes = 32 * 1024 * 1024;
    unsigned m_timeoutMs = 15000;
};

// A byte proxy only: the browser's contract validator owns every DTO decision.
// No upstream credential, request body, or response body reaches the log sink.
class ProviderProxy {
    using Deadline = std::chrono::steady_clock::time_point;
    struct Descriptor {
        int m_value = -1;
        explicit Descriptor(int value = -1) : m_value(value) {}
        ~Descriptor() { if (m_value >= 0) close(m_value); }
        Descriptor(const Descriptor &) = delete;
        Descriptor &operator=(const Descriptor &) = delete;
    };
    ProviderEndpoint endpoint_;
    std::string token_;
    ProviderProxyPolicy policy_;
    std::function<void(const ProviderProxyError &,const std::string &)> report_;
    mutable std::mutex activeMutex_;
    mutable std::set<int> clients_, upstreams_;
    mutable bool closed_ = false;
    struct ActiveClient {
        const ProviderProxy *m_proxy;
        int m_descriptor;
        ~ActiveClient() {
            std::lock_guard<std::mutex> lock(m_proxy->activeMutex_);
            m_proxy->clients_.erase(m_descriptor);
        }
    };
    struct ActiveUpstream {
        const ProviderProxy *m_proxy;
        int m_descriptor;
        ~ActiveUpstream() {
            std::lock_guard<std::mutex> lock(m_proxy->activeMutex_);
            m_proxy->upstreams_.erase(m_descriptor);
        }
    };
    bool Closed() const { std::lock_guard<std::mutex> lock(activeMutex_); return closed_; }

    static bool IsCancelled(const ProviderProxyError &error) { return error.m_code == "CANCELLED"; }
    static std::map<std::string,std::string> Headers(const std::string &head, const std::string &code = "provider.forbidden") {
        std::map<std::string,std::string> result;
        std::istringstream input(head);
        std::string line;
        std::getline(input,line);
        while (std::getline(input,line) && !TrimHeader(line).empty()) {
            const auto colon = line.find(':');
            if (colon == std::string::npos || colon == 0)
                throw ProviderProxyError(code,"Malformed provider HTTP headers");
            const auto name = LowerHeader(TrimHeader(line.substr(0,colon))), value = TrimHeader(line.substr(colon + 1));
            if (name.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-") != std::string::npos ||
                value.find_first_of("\r\n") != std::string::npos || !result.emplace(name,value).second)
                throw ProviderProxyError(code,"Invalid or repeated provider HTTP header");
        }
        return result;
    }
    static bool PeerIsLoopback(int client) {
        sockaddr_storage peer{}; socklen_t size = sizeof(peer);
        if (getpeername(client,reinterpret_cast<sockaddr *>(&peer),&size)) return false;
        if (peer.ss_family == AF_INET) return ntohl(reinterpret_cast<const sockaddr_in *>(&peer)->sin_addr.s_addr) == 0x7f000001;
        return peer.ss_family == AF_INET6 && IN6_IS_ADDR_LOOPBACK(&reinterpret_cast<const sockaddr_in6 *>(&peer)->sin6_addr);
    }
    static bool LocalHost(const std::string &host) {
        try { return ProviderEndpoint::Parse("http://" + host).m_enabled; }
        catch (const ProviderProxyError &) { return false; }
    }
    static bool SecretEquals(const std::string &left, const std::string &right) {
        if (left.size() != right.size()) return false;
        unsigned char different = 0;
        for (size_t index = 0; index < left.size(); ++index) different |= left[index] ^ right[index];
        return different == 0;
    }
    static void Wait(int descriptor, short flags, int client, Deadline deadline) {
        while (true) {
            const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - std::chrono::steady_clock::now()).count();
            if (remaining <= 0) throw ProviderProxyError("provider.timeout","Provider request timed out");
            pollfd ready[2] = {{descriptor,flags,0},{client,POLLIN,0}};
            const auto count = poll(ready,client < 0 ? 1 : 2,static_cast<int>(std::min<long long>(remaining,15000)));
            if (count < 0 && errno == EINTR) continue;
            if (count < 0) throw ProviderProxyError("provider.unreachable","Provider I/O wait failed",errno);
            if (!count) continue;
            if (client >= 0 && ready[1].revents) {
                char peek;
                const auto received = recv(client,&peek,1,MSG_PEEK | MSG_DONTWAIT);
                if (!received || (received < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) ||
                    (ready[1].revents & (POLLERR | POLLHUP | POLLNVAL)))
                    throw ProviderProxyError("CANCELLED","Provider client disconnected");
                if (received > 0) throw ProviderProxyError("provider.forbidden","Unexpected trailing provider request data");
            }
            if (ready[0].revents & (flags | POLLHUP | POLLERR | POLLNVAL)) return;
        }
    }
    static void Send(int descriptor, const std::string &text, int client, Deadline deadline) {
        size_t offset = 0;
        while (offset < text.size()) {
            Wait(descriptor,POLLOUT,client,deadline);
            const auto count = send(descriptor,text.data() + offset,text.size() - offset,MSG_NOSIGNAL | MSG_DONTWAIT);
            if (count < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
            if (count <= 0) throw ProviderProxyError("provider.unreachable","Provider upstream write failed",errno);
            offset += static_cast<size_t>(count);
        }
    }
    static bool SendClient(int client, const std::string &text, Deadline deadline) {
        try { Send(client,text,-1,deadline); return true; }
        catch (const ProviderProxyError &) { return false; }
    }
    int Connect(int client, Deadline deadline) const {
        const int descriptor = socket(endpoint_.m_ipv6 ? AF_INET6 : AF_INET,SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK,0);
        if (descriptor < 0) throw ProviderProxyError("provider.unreachable","Cannot create provider connection",errno);
        Descriptor guard(descriptor);
        sockaddr_storage address{};
        socklen_t size;
        if (endpoint_.m_ipv6) {
            auto &ipv6 = *reinterpret_cast<sockaddr_in6 *>(&address);
            ipv6.sin6_family = AF_INET6; ipv6.sin6_addr = in6addr_loopback; ipv6.sin6_port = htons(endpoint_.m_port);
            size = sizeof(ipv6);
        } else {
            auto &ipv4 = *reinterpret_cast<sockaddr_in *>(&address);
            ipv4.sin_family = AF_INET; ipv4.sin_addr.s_addr = htonl(INADDR_LOOPBACK); ipv4.sin_port = htons(endpoint_.m_port);
            size = sizeof(ipv4);
        }
        if (connect(descriptor,reinterpret_cast<sockaddr *>(&address),size) && errno != EINPROGRESS)
            throw ProviderProxyError("provider.unreachable","Cannot connect to provider",errno);
        Wait(descriptor,POLLOUT,client,deadline);
        int errorNumber = 0; socklen_t length = sizeof(errorNumber);
        if (getsockopt(descriptor,SOL_SOCKET,SO_ERROR,&errorNumber,&length) || errorNumber)
            throw ProviderProxyError("provider.unreachable","Cannot connect to provider",errorNumber ? errorNumber : errno);
        guard.m_value = -1;
        return descriptor;
    }
    static bool ReadMore(int descriptor, std::string &buffer, int client, Deadline &deadline, unsigned idleTimeout = 0) {
        char data[32768];
        while (true) {
            Wait(descriptor,POLLIN,client,deadline);
            const auto count = recv(descriptor,data,sizeof(data),MSG_DONTWAIT);
            if (count < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
            if (count < 0) throw ProviderProxyError("provider.unreachable","Provider response read failed",errno);
            if (!count) return false;
            buffer.append(data,static_cast<size_t>(count));
            if (idleTimeout) deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(idleTimeout);
            return true;
        }
    }
    static size_t Size(const std::string &text, size_t limit, const std::string &code) {
        if (text.empty() || text.find_first_not_of("0123456789") != std::string::npos)
            throw ProviderProxyError(code,"Invalid provider content length");
        size_t value = 0;
        for (const char digit : text) {
            const auto number = static_cast<size_t>(digit - '0');
            if (number > limit || value > (limit - number) / 10)
                throw ProviderProxyError(code,"Provider content exceeds the response or request limit");
            value = value * 10 + number;
        }
        return value;
    }
    std::string ReadRequest(int client, const std::string &request, const std::map<std::string,std::string> &fields, Deadline &deadline) const {
        const auto length = fields.find("content-length"), type = fields.find("content-type");
        if (type == fields.end() || LowerHeader(type->second.substr(0,type->second.find(';'))) != "application/json")
            throw ProviderProxyError("provider.invalid-request","Provider RPC requires JSON content type",0,415);
        if (length == fields.end() || fields.count("transfer-encoding"))
            throw ProviderProxyError("provider.invalid-request","Provider RPC requires a bounded request with content length");
        const size_t count = Size(length->second,policy_.m_maxRequestBytes,"provider.request-limit");
        const auto end = request.find("\r\n\r\n");
        std::string body = request.substr(end + 4);
        if (body.size() > count) throw ProviderProxyError("provider.forbidden","Unexpected trailing provider request data");
        while (body.size() < count) {
            // Read only the declared request body; no DTO parsing in the launcher.
            Wait(client,POLLIN,-1,deadline);
            char buffer[32768];
            const auto received = recv(client,buffer,std::min(sizeof(buffer),count - body.size()),MSG_DONTWAIT);
            if (received < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
            if (received <= 0) throw ProviderProxyError("CANCELLED","Provider client disconnected");
            body.append(buffer,static_cast<size_t>(received));
        }
        return body;
    }
    void ReadBody(int upstream, std::string buffer, const std::map<std::string,std::string> &fields, int client,
                  Deadline &deadline, bool streaming, const std::function<void(const std::string &)> &write) const {
        size_t delivered = 0;
        auto consume = [&](size_t count) {
            if (count > policy_.m_maxResponseBytes - delivered)
                throw ProviderProxyError("provider.response-limit","Provider response exceeds 32 MiB");
            if (count) { write(buffer.substr(0,count)); buffer.erase(0,count); delivered += count; }
        };
        auto read = [&] { return ReadMore(upstream,buffer,client,deadline,streaming ? policy_.m_timeoutMs : 0); };
        const auto transfer = fields.find("transfer-encoding"), length = fields.find("content-length");
        if (transfer != fields.end()) {
            if (LowerHeader(transfer->second) != "chunked" || length != fields.end())
                throw ProviderProxyError("provider.unreachable","Unsupported provider response framing");
            while (true) {
                while (buffer.find("\r\n") == std::string::npos) {
                    if (buffer.size() > 128 || !read()) throw ProviderProxyError("provider.unreachable","Invalid provider response chunk");
                }
                const auto lineEnd = buffer.find("\r\n");
                const auto line = buffer.substr(0,lineEnd), digits = line.substr(0,line.find(';'));
                if (lineEnd > 128 || digits.empty() || digits.size() > 16 || digits.find_first_not_of("0123456789abcdefABCDEF") != std::string::npos)
                    throw ProviderProxyError("provider.unreachable","Invalid provider response chunk");
                unsigned long long count = 0;
                for (const auto digit : digits) {
                    const unsigned number = digit <= '9' ? digit - '0' : std::tolower(static_cast<unsigned char>(digit)) - 'a' + 10;
                    if (count > policy_.m_maxResponseBytes / 16 || count * 16 + number > policy_.m_maxResponseBytes - delivered)
                        throw ProviderProxyError("provider.response-limit","Provider response exceeds 32 MiB");
                    count = count * 16 + number;
                }
                buffer.erase(0,lineEnd + 2);
                if (!count) {
                    size_t trailers = 0;
                    while (true) {
                        while (buffer.find("\r\n") == std::string::npos) {
                            if (buffer.size() + trailers > 16384 || !read()) throw ProviderProxyError("provider.unreachable","Invalid provider response trailers");
                        }
                        const auto end = buffer.find("\r\n");
                        trailers += end + 2;
                        if (trailers > 16384) throw ProviderProxyError("provider.unreachable","Provider response trailers exceed budget");
                        buffer.erase(0,end + 2);
                        if (!end) return;
                    }
                }
                size_t remaining = static_cast<size_t>(count);
                while (remaining) {
                    if (buffer.empty() && !read()) throw ProviderProxyError("provider.unreachable","Incomplete provider response chunk");
                    const auto available = std::min(buffer.size(),remaining);
                    consume(available); remaining -= available;
                }
                while (buffer.size() < 2) if (!read()) throw ProviderProxyError("provider.unreachable","Incomplete provider response chunk");
                if (buffer.substr(0,2) != "\r\n") throw ProviderProxyError("provider.unreachable","Invalid provider response chunk terminator");
                buffer.erase(0,2);
            }
        }
        if (length != fields.end()) {
            const auto count = Size(length->second,policy_.m_maxResponseBytes,"provider.response-limit");
            while (delivered < count) {
                if (buffer.empty() && !read()) throw ProviderProxyError("provider.unreachable","Incomplete provider response");
                consume(std::min(buffer.size(),count - delivered));
            }
            return;
        }
        do { consume(buffer.size()); } while (read());
    }
    static int ErrorStatus(const std::string &code) {
        return code == "provider.unauthorized" ? 401 : code == "provider.forbidden" ? 403 :
            code == "provider.request-limit" || code == "provider.response-limit" ? 413 : code == "provider.timeout" ? 504 :
            code == "provider.busy" ? 503 : code == "provider.invalid-request" ? 400 : 502;
    }
    static std::string ResponseHead(int status, const std::string &type, const std::string &length = "") {
        const std::string phrase = status == 200 ? "OK" : status == 401 ? "Unauthorized" : status == 403 ? "Forbidden" :
            status == 400 ? "Bad Request" : status == 405 ? "Method Not Allowed" : status == 415 ? "Unsupported Media Type" :
            status == 413 ? "Content Too Large" : status == 504 ? "Gateway Timeout" : status == 503 ? "Service Unavailable" : "Bad Gateway";
        return "HTTP/1.1 " + std::to_string(status) + " " + phrase + "\r\nContent-Type: " + type +
            "\r\nCache-Control: no-store\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\n" +
            (length.empty() ? "" : "Content-Length: " + length + "\r\n") + "\r\n";
    }
    void Report(const ProviderProxyError &error, const std::string &path) const {
        if (!IsCancelled(error) && !Closed() && report_) try { report_(error,path); } catch (...) {}
    }
  public:
    static std::string ReadToken(int tokenFd = -1) {
        std::string token;
        if (tokenFd < -1) throw ProviderProxyError("provider.invalid-token-fd","Invalid provider token descriptor");
        if (tokenFd >= 0) {
            Descriptor original(tokenFd);
            const int flags = fcntl(tokenFd,F_GETFD);
            if (flags < 0 || fcntl(tokenFd,F_SETFD,flags | FD_CLOEXEC))
                throw ProviderProxyError("provider.invalid-token-fd","Cannot read provider token descriptor",errno);
            Descriptor copy(fcntl(tokenFd,F_DUPFD_CLOEXEC,3));
            if (copy.m_value < 0) throw ProviderProxyError("provider.invalid-token-fd","Cannot read provider token descriptor",errno);
            const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(2);
            while (true) {
                pollfd ready{copy.m_value,POLLIN,0};
                const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - std::chrono::steady_clock::now()).count();
                if (remaining <= 0) throw ProviderProxyError("provider.invalid-token-fd","Provider token descriptor timed out");
                const auto available = poll(&ready,1,static_cast<int>(remaining));
                if (available < 0 && errno == EINTR) continue;
                if (available <= 0) throw ProviderProxyError("provider.invalid-token-fd","Cannot read provider token descriptor",errno);
                char buffer[1024];
                const auto count = read(copy.m_value,buffer,sizeof(buffer));
                if (count < 0 && errno == EINTR) continue;
                if (count < 0) throw ProviderProxyError("provider.invalid-token-fd","Cannot read provider token descriptor",errno);
                if (!count) break;
                token.append(buffer,static_cast<size_t>(count));
                if (token.size() > 4096) throw ProviderProxyError("provider.invalid-token","Provider token exceeds budget");
                if (token.find('\n') != std::string::npos) break;
            }
        } else {
            const char *configured = std::getenv("NGB_PROVIDER_TOKEN");
            if (configured) token = configured;
        }
        unsetenv("NGB_PROVIDER_TOKEN");
        if (tokenFd >= 0 && !token.empty() && token.back() == '\n') {
            token.pop_back();
            if (!token.empty() && token.back() == '\r') token.pop_back();
        }
        if (token.empty() || token.size() > 4096 || std::any_of(token.begin(),token.end(),[](unsigned char value) { return value < 33 || value > 126; }))
            throw ProviderProxyError("provider.invalid-token","Provider token must be a nonempty bounded header value");
        return token;
    }
    ProviderProxy(const std::string &url, std::string token, ProviderProxyPolicy policy = {},
                  std::function<void(const ProviderProxyError &,const std::string &)> report = {})
        : endpoint_(ProviderEndpoint::Parse(url)), token_(std::move(token)), policy_(policy), report_(std::move(report)) {
        if (policy_.m_timeoutMs < 1 || policy_.m_timeoutMs > 15000 || !policy_.m_maxRequestBytes || !policy_.m_maxResponseBytes ||
            policy_.m_maxRequestBytes > 32 * 1024 * 1024 || policy_.m_maxResponseBytes > 32 * 1024 * 1024)
            throw ProviderProxyError("provider.forbidden","Invalid provider proxy limits");
        if (endpoint_.m_enabled && (token_.empty() || token_.size() > 4096 || std::any_of(token_.begin(),token_.end(),
                [](unsigned char value) { return value < 33 || value > 126; })))
            throw ProviderProxyError("provider.invalid-token","Provider token must be a nonempty bounded header value");
    }
    bool Enabled() const { return endpoint_.m_enabled; }
    void Close() const {
        std::lock_guard<std::mutex> lock(activeMutex_);
        closed_ = true;
        for (const int descriptor : clients_) shutdown(descriptor,SHUT_RDWR);
        for (const int descriptor : upstreams_) shutdown(descriptor,SHUT_RDWR);
    }
    static bool Matches(const std::string &target) {
        const auto path = target.substr(0,target.find_first_of("?#"));
        return path == "/api/provider/config" || path == "/api/provider/rpc" || path == "/api/provider/events";
    }
    bool Route(int client, const std::string &method, const std::string &target, const std::string &request,
               const std::string &pair, int *httpStatus = nullptr) const {
        if (!Matches(target)) return false;
        bool responseStarted = false;
        auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(policy_.m_timeoutMs);
        const std::string path = target.substr(0,target.find_first_of("?#"));
        try {
            const auto end = request.find("\r\n\r\n");
            if (end == std::string::npos || end > 16384) throw ProviderProxyError("provider.forbidden","Invalid provider request headers");
            const auto fields = Headers(request.substr(0,end + 4));
            const auto auth = fields.find("authorization"), host = fields.find("host"), origin = fields.find("origin");
            if (!PeerIsLoopback(client) || host == fields.end() || !LocalHost(host->second) ||
                (origin != fields.end() && origin->second != "http://" + host->second))
                throw ProviderProxyError("provider.forbidden","Provider proxy requires a loopback same-origin request");
            if (auth == fields.end() || !SecretEquals(auth->second,"Bearer " + pair))
                throw ProviderProxyError("provider.unauthorized","Provider proxy requires session authorization");
            if (target != path) throw ProviderProxyError("provider.invalid-request","Provider proxy does not accept query parameters");
            if (path == "/api/provider/rpc" ? method != "POST" : method != "GET")
                throw ProviderProxyError("provider.invalid-request","Invalid provider proxy method",0,405);
            if (path == "/api/provider/config") {
                const auto text = Json{{"enabled",endpoint_.m_enabled},{"protocol","ngb-provider/1.0"}}.dump();
                if (httpStatus) *httpStatus = 200;
                if (!SendClient(client,ResponseHead(200,"application/json; charset=utf-8",std::to_string(text.size())) + text,deadline))
                    throw ProviderProxyError("CANCELLED","Provider client disconnected");
                return true;
            }
            if (!endpoint_.m_enabled) throw ProviderProxyError("provider.unreachable","Provider is not configured");
            {
                std::lock_guard<std::mutex> lock(activeMutex_);
                if (closed_) throw ProviderProxyError("CANCELLED","Provider proxy is stopping");
                if (clients_.size() >= 8) throw ProviderProxyError("provider.busy","Provider proxy capacity reached");
                clients_.insert(client);
            }
            ActiveClient activeClient{this,client};
            const bool streaming = path == "/api/provider/events";
            std::string body = streaming ? "" : ReadRequest(client,request,fields,deadline);
            if (streaming && (fields.count("transfer-encoding") || (fields.count("content-length") && fields.at("content-length") != "0") ||
                request.size() != end + 4)) throw ProviderProxyError("provider.invalid-request","Provider events do not accept a request body");
            std::string lastId;
            if (streaming && fields.count("last-event-id")) {
                lastId = fields.at("last-event-id");
                if (lastId.empty() || lastId.size() > 16 || lastId.find_first_not_of("0123456789") != std::string::npos ||
                    std::stoull(lastId) > 9007199254740991ULL)
                    throw ProviderProxyError("provider.invalid-request","Invalid provider event cursor");
                lastId = "Last-Event-ID: " + lastId + "\r\n";
            }
            Descriptor upstream(Connect(client,deadline));
            {
                std::lock_guard<std::mutex> lock(activeMutex_);
                if (closed_) throw ProviderProxyError("CANCELLED","Provider proxy is stopping");
                upstreams_.insert(upstream.m_value);
            }
            ActiveUpstream activeUpstream{this,upstream.m_value};
            const auto upstreamHead = method + (streaming ? " /events HTTP/1.1\r\n" : " /rpc HTTP/1.1\r\n") +
                "Host: " + endpoint_.m_host + ":" + std::to_string(endpoint_.m_port) + "\r\nAuthorization: Bearer " + token_ +
                "\r\nConnection: close\r\nAccept-Encoding: identity\r\nAccept: " + (streaming ? "text/event-stream" : "application/json") + "\r\n" + lastId +
                (streaming ? "" : "Content-Type: application/json\r\nContent-Length: " + std::to_string(body.size()) + "\r\n") + "\r\n";
            Send(upstream.m_value,upstreamHead + body,client,deadline);
            std::string response;
            while (response.find("\r\n\r\n") == std::string::npos) {
                if (response.size() > 16384 || !ReadMore(upstream.m_value,response,client,deadline))
                    throw ProviderProxyError("provider.unreachable","Invalid provider response headers");
            }
            const auto headerEnd = response.find("\r\n\r\n");
            if (headerEnd > 16384) throw ProviderProxyError("provider.unreachable","Provider response headers exceed budget");
            std::istringstream statusLine(response.substr(0,response.find("\r\n")));
            std::string version; int status = 0;
            statusLine >> version >> status;
            if ((version != "HTTP/1.1" && version != "HTTP/1.0") || status != 200)
                throw ProviderProxyError("provider.unreachable","Provider returned an unsuccessful HTTP response");
            const auto responseFields = Headers(response.substr(0,headerEnd + 4),"provider.unreachable");
            if (responseFields.count("content-encoding") && LowerHeader(responseFields.at("content-encoding")) != "identity")
                throw ProviderProxyError("provider.unreachable","Unsupported provider content encoding");
            if (responseFields.count("content-length")) Size(responseFields.at("content-length"),policy_.m_maxResponseBytes,"provider.response-limit");
            if (responseFields.count("transfer-encoding") &&
                (LowerHeader(responseFields.at("transfer-encoding")) != "chunked" || responseFields.count("content-length")))
                throw ProviderProxyError("provider.unreachable","Unsupported provider response framing");
            std::string collected;
            if (streaming) {
                deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(policy_.m_timeoutMs);
                if (httpStatus) *httpStatus = 200;
                if (!SendClient(client,ResponseHead(200,"text/event-stream; charset=utf-8"),deadline))
                    throw ProviderProxyError("CANCELLED","Provider client disconnected");
                responseStarted = true;
            }
            ReadBody(upstream.m_value,response.substr(headerEnd + 4),responseFields,client,deadline,streaming,[&](const std::string &part) {
                if (streaming) {
                    if (!SendClient(client,part,deadline)) throw ProviderProxyError("CANCELLED","Provider client disconnected");
                } else collected += part;
            });
            if (!streaming) {
                if (httpStatus) *httpStatus = 200;
                if (!SendClient(client,ResponseHead(200,"application/json; charset=utf-8",std::to_string(collected.size())) + collected,deadline))
                    throw ProviderProxyError("CANCELLED","Provider client disconnected");
            }
        } catch (const ProviderProxyError &error) {
            Report(error,path);
            if (!responseStarted && !IsCancelled(error) && !Closed()) {
                const auto body = Json{{"error",{{"code",error.m_code},{"message",error.what()}}}}.dump();
                const int status = error.m_httpStatus ? error.m_httpStatus : ErrorStatus(error.m_code);
                if (httpStatus) *httpStatus = status;
                SendClient(client,ResponseHead(status,"application/json; charset=utf-8",std::to_string(body.size())) + body,
                    std::chrono::steady_clock::now() + std::chrono::seconds(2));
            }
        }
        return true;
    }
};
} // namespace ngb
