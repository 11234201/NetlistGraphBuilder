#pragma once

#include <cstdint>
#include <exception>
#include <functional>
#include <memory>
#include <string>

namespace ngb {

class Json;
class Provider;
class SnapshotCatalog;

// POSIX-only transport. It never observes, calls or retains the host DesignDB.
// Stop must run before Provider and SnapshotCatalog are destroyed. It is also
// called by the destructor and is safe to repeat.
class LoopbackHttpServer {
public:
    using DiagnosticSink = std::function<void(const Json&, std::exception_ptr)>;

    LoopbackHttpServer(Provider& provider, SnapshotCatalog& catalog, std::string token);
    ~LoopbackHttpServer();
    LoopbackHttpServer(const LoopbackHttpServer&) = delete;
    LoopbackHttpServer& operator=(const LoopbackHttpServer&) = delete;

    std::uint16_t Start();
    void Stop();
    std::uint16_t Port() const;
    void PublishRevision(std::uint64_t revision);
    // Install before Start. Sink exceptions cannot affect transport outcomes.
    // The second argument retains the original C++ exception when available;
    // adapters must sanitize it before persistence and must never log raw HTTP.
    void SetDiagnosticSink(DiagnosticSink sink);

private:
    class Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace ngb
