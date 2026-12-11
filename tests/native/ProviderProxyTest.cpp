#include "ProviderProxy.h"
#include <atomic>
#include <future>
#include <iostream>
#include <thread>
#include <vector>

using ngb::Json;
namespace {
void Require(bool value, const char *message) { if (!value) throw std::runtime_error(message); }
template <typename Callback> void Invalid(Callback callback, const std::string &code) {
    try { callback(); }
    catch (const ngb::ProviderProxyError &error) { Require(error.m_code == code,"Unexpected provider validation error"); return; }
    throw std::runtime_error("Invalid provider input accepted");
}
void Send(int descriptor, const std::string &text) {
    size_t sent = 0;
    while (sent < text.size()) {
        const auto count = send(descriptor,text.data() + sent,text.size() - sent,MSG_NOSIGNAL);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return;
        sent += static_cast<size_t>(count);
    }
}
std::string Read(int descriptor) {
    std::string result; char data[4096];
    while (true) {
        const auto count = recv(descriptor,data,sizeof(data),0);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return result;
        result.append(data,static_cast<size_t>(count));
    }
}
int Listen(int &port) {
    const auto listener = socket(AF_INET,SOCK_STREAM | SOCK_CLOEXEC,0);
    Require(listener >= 0,"Test listener creation failed");
    sockaddr_in address{}; address.sin_family = AF_INET; address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    Require(!bind(listener,reinterpret_cast<sockaddr *>(&address),sizeof(address)) && !listen(listener,4),"Test listener bind failed");
    socklen_t size = sizeof(address);
    getsockname(listener,reinterpret_cast<sockaddr *>(&address),&size); port = ntohs(address.sin_port);
    return listener;
}
std::pair<int,int> ClientPair() {
    int port; const auto listener = Listen(port);
    const auto client = socket(AF_INET,SOCK_STREAM | SOCK_CLOEXEC,0);
    sockaddr_in address{}; address.sin_family = AF_INET; address.sin_addr.s_addr = htonl(INADDR_LOOPBACK); address.sin_port = htons(port);
    Require(!connect(client,reinterpret_cast<sockaddr *>(&address),sizeof(address)),"Test client connection failed");
    const auto accepted = accept4(listener,nullptr,nullptr,SOCK_CLOEXEC);
    close(listener);
    timeval timeout{3,0};
    setsockopt(client,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof(timeout));
    setsockopt(accepted,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof(timeout));
    return {client,accepted};
}
std::string Request(const std::string &method = "POST", const std::string &path = "/api/provider/rpc",
                    const std::string &body = "{}", const std::string &headers = "Authorization: Bearer local-pair\r\n") {
    return method + " " + path + " HTTP/1.1\r\nHost: 127.0.0.1:12345\r\nOrigin: http://127.0.0.1:12345\r\n" + headers +
        (method == "POST" ? "Content-Type: application/json\r\nContent-Length: " + std::to_string(body.size()) + "\r\n" : "") + "\r\n" +
        (method == "POST" ? body : "");
}
std::string Run(ngb::ProviderProxy &proxy, const std::string &request) {
    const auto pair = ClientPair();
    const auto first = request.find(' '), second = request.find(' ',first + 1);
    // main.cpp already consumes the request header and passes it to Route.
    std::thread task([&] {
        proxy.Route(pair.second,request.substr(0,first),request.substr(first + 1,second - first - 1),request,"local-pair");
        close(pair.second);
    });
    const auto result = Read(pair.first);
    close(pair.first); task.join(); return result;
}
std::string Body(const std::string &response) {
    const auto end = response.find("\r\n\r\n");
    Require(end != std::string::npos,"Missing provider HTTP response header");
    return response.substr(end + 4);
}
class Upstream {
    int listener_;
    std::thread thread_;
  public:
    int m_port;
    std::string m_request;
    std::atomic<bool> m_disconnected{false};
    explicit Upstream(std::string response, unsigned delay = 0, bool awaitDisconnect = false) : listener_(-1) {
        listener_ = Listen(m_port);
        thread_ = std::thread([this,response,delay,awaitDisconnect] {
            pollfd ready{listener_,POLLIN,0};
            if (poll(&ready,1,3000) <= 0) return;
            const auto client = accept4(listener_,nullptr,nullptr,SOCK_CLOEXEC);
            if (client < 0) return;
            timeval timeout{2,0}; setsockopt(client,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof(timeout));
            char buffer[4096];
            while (m_request.find("\r\n\r\n") == std::string::npos) {
                const auto count = recv(client,buffer,sizeof(buffer),0);
                if (count <= 0) { close(client); return; }
                m_request.append(buffer,static_cast<size_t>(count));
            }
            const auto lengthField = m_request.find("Content-Length: ");
            if (lengthField != std::string::npos) {
                const auto length = std::stoul(m_request.substr(lengthField + 16));
                const auto end = m_request.find("\r\n\r\n") + 4;
                while (m_request.size() < end + length) {
                    const auto count = recv(client,buffer,sizeof(buffer),0);
                    if (count <= 0) break;
                    m_request.append(buffer,static_cast<size_t>(count));
                }
            }
            if (delay) std::this_thread::sleep_for(std::chrono::milliseconds(delay));
            Send(client,response);
            if (awaitDisconnect) m_disconnected = recv(client,buffer,sizeof(buffer),0) == 0;
            close(client);
        });
    }
    ~Upstream() { if (thread_.joinable()) thread_.join(); close(listener_); }
    std::string Url() const { return "http://127.0.0.1:" + std::to_string(m_port); }
    void Join() { if (thread_.joinable()) thread_.join(); }
};
void VerifyValidation() {
    for (const auto &url : {"https://127.0.0.1:1","http://localhost:2","http://127.1:3","http://2130706433:4",
        "http://127.0.0.1:0","http://127.0.0.1:01","http://127.0.0.1:65536","http://127.0.0.1:1/",
        "http://127.0.0.1:1/path","http://127.0.0.1:1?token=private","http://user:pass@127.0.0.1:1","http://[::1]:1#secret"})
        Invalid([&] { ngb::ProviderEndpoint::Parse(url); },"provider.invalid-endpoint");
    Require(ngb::ProviderEndpoint::Parse("http://[::1]:65535").m_ipv6,"IPv6 loopback endpoint rejected");
    setenv("NGB_PROVIDER_TOKEN","upstream-secret",1);
    Require(ngb::ProviderProxy::ReadToken() == "upstream-secret" && !std::getenv("NGB_PROVIDER_TOKEN"),"Provider environment token was not consumed safely");
    setenv("NGB_PROVIDER_TOKEN","bad\r\nheader",1);
    Invalid([] { ngb::ProviderProxy::ReadToken(); },"provider.invalid-token");
    int pipeEnds[2]; Require(!pipe(pipeEnds),"Cannot create token descriptor");
    write(pipeEnds[1],"fd-secret\n",10); close(pipeEnds[1]);
    Require(ngb::ProviderProxy::ReadToken(pipeEnds[0]) == "fd-secret" && fcntl(pipeEnds[0],F_GETFD) == -1 && errno == EBADF,"Token descriptor was not consumed and closed");
    std::vector<std::string> errors;
    ngb::ProviderProxy disabled("","",{},[&](const auto &error,const auto &) { errors.push_back(error.m_code); });
    auto response = Run(disabled,Request("GET","/api/provider/config",""));
    Require(Json::parse(Body(response)).at("enabled") == false,"Disabled provider discovery failed");
    response = Run(disabled,Request("GET","/api/provider/config","",""));
    Require(response.find(" 401 ") != std::string::npos && errors.back() == "provider.unauthorized","Missing local bearer authorization check");
    response = Run(disabled,Request("GET","/api/provider/config?secret=x",""));
    Require(response.find(" 400 ") != std::string::npos,"Provider query injection accepted");
    Require(response.find("upstream-secret") == std::string::npos,"Provider credential exposed");
    ngb::ProviderProxy enabled("http://127.0.0.1:1","upstream-secret");
    for (const auto &cursor : {"-1","1e2","9007199254740992",""}) {
        response = Run(enabled,Request("GET","/api/provider/events","",std::string("Authorization: Bearer local-pair\r\nLast-Event-ID: ") + cursor + "\r\n"));
        Require(response.find(" 400 ") != std::string::npos,"Invalid provider event cursor was not rejected before upstream connection");
    }
}
void VerifyRpc() {
    const std::string payload = "{\"result\":{\"__proto__\":\"opaque provider bytes\"}}";
    Upstream upstream("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: " + std::to_string(payload.size()) + "\r\n\r\n" + payload);
    std::vector<std::string> errors;
    ngb::ProviderProxy proxy(upstream.Url(),"upstream-secret",{},[&](const auto &error,const auto &) { errors.push_back(error.m_code); });
    const auto response = Run(proxy,Request("POST","/api/provider/rpc","{\"jsonrpc\":\"2.0\",\"id\":1}"));
    upstream.Join();
    Require(response.find(" 200 ") != std::string::npos && Body(response) == payload && errors.empty(),"RPC byte-transparent proxy failed");
    Require(upstream.m_request.rfind("POST /rpc HTTP/1.1\r\n",0) == 0 &&
        upstream.m_request.find("Authorization: Bearer upstream-secret\r\n") != std::string::npos &&
        upstream.m_request.find("local-pair") == std::string::npos,"Proxy target or separate credentials were not preserved");
    Require(response.find("upstream-secret") == std::string::npos,"Upstream bearer leaked to client");
}
void VerifyChunkedAndEvents() {
    for (const bool streaming : {false,true}) {
        const std::string payload = streaming ? "event: revision.changed\ndata: {\"revision\":2}\n\n" : "{\"jsonrpc\":\"2.0\",\"result\":null}";
        std::ostringstream size; size << std::hex << payload.size();
        Upstream upstream("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n" + size.str() + ";extension=yes\r\n" + payload + "\r\n0\r\nX-End: done\r\n\r\n");
        ngb::ProviderProxy proxy(upstream.Url(),"upstream-secret");
        const auto response = Run(proxy,Request(streaming ? "GET" : "POST",streaming ? "/api/provider/events" : "/api/provider/rpc","{}",
            "Authorization: Bearer local-pair\r\nLast-Event-ID: 12\r\n"));
        upstream.Join();
        Require(response.find(" 200 ") != std::string::npos && Body(response) == payload,"Chunked provider body was not decoded transparently");
        Require(response.find("Transfer-Encoding") == std::string::npos,"Upstream chunk framing reached the client");
        if (streaming) Require(upstream.m_request.find("GET /events HTTP/1.1\r\n") == 0 &&
            upstream.m_request.find("Last-Event-ID: 12\r\n") != std::string::npos,"Provider event cursor was not forwarded");
    }
}
void VerifyFailureAndCancellation() {
    for (const std::string head : {"HTTP/1.1 500 Error\r\nContent-Length: 0\r\n\r\n",
        "HTTP/1.1 302 Found\r\nLocation: http://example.invalid/secret\r\nContent-Length: 0\r\n\r\n",
        "HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n",
        "HTTP/1.1 201 Created\r\nContent-Length: 0\r\n\r\n",
        "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 0\r\n\r\n",
        "HTTP/1.1 200 OK\r\nBroken Header\r\nContent-Length: 0\r\n\r\n"}) {
        Upstream upstream(head);
        ngb::ProviderProxyPolicy policy; policy.m_maxResponseBytes = 32;
        std::vector<ngb::Json> errors;
        ngb::ProviderProxy proxy(upstream.Url(),"upstream-secret",policy,[&](const auto &error,const auto &path) {
            errors.push_back({{"code",error.m_code},{"operation","provider.request"},{"path",path}});
        });
        const auto response = Run(proxy,Request());
        Require(errors.size() == 1 && errors[0].at("operation") == "provider.request","Provider failure did not reach its owning diagnostic once");
        Require(response.find("upstream-secret") == std::string::npos && response.find("example.invalid") == std::string::npos,"Provider diagnostics leaked credentials or upstream input");
        Require(response.find(head.find("99") != std::string::npos ? " 413 " : " 502 ") != std::string::npos,"Wrong provider failure status");
    }
    {
        Upstream upstream("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}",100);
        ngb::ProviderProxyPolicy policy; policy.m_timeoutMs = 30;
        std::vector<std::string> errors;
        ngb::ProviderProxy proxy(upstream.Url(),"upstream-secret",policy,[&](const auto &error,const auto &) { errors.push_back(error.m_code); });
        Require(Run(proxy,Request()).find(" 504 ") != std::string::npos && errors == std::vector<std::string>{"provider.timeout"},"Provider timeout was not bounded or diagnosed");
    }
    for (const bool stopping : {false,true}) {
        Upstream upstream("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n: ready\n\n",0,true);
        std::vector<std::string> errors;
        ngb::ProviderProxy proxy(upstream.Url(),"upstream-secret",{},[&](const auto &error,const auto &) { errors.push_back(error.m_code); });
        const auto pair = ClientPair(); const auto request = Request("GET","/api/provider/events","");
        std::thread task([&] { proxy.Route(pair.second,"GET","/api/provider/events",request,"local-pair"); close(pair.second); });
        char buffer[1024]; Require(recv(pair.first,buffer,sizeof(buffer),0) > 0,"Provider event stream did not start");
        if (stopping) proxy.Close();
        else close(pair.first);
        task.join(); upstream.Join();
        if (stopping) close(pair.first);
        Require(upstream.m_disconnected && errors.empty(),"Cancelled or stopped provider stream must close upstream without an error log");
    }
}
}
int main() {
    try { VerifyValidation(); VerifyRpc(); VerifyChunkedAndEvents(); VerifyFailureAndCancellation(); }
    catch (const std::exception &error) { std::cerr << error.what() << '\n'; return 1; }
    std::cout << "Provider proxy passed\n";
}
