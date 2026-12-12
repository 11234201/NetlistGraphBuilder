#pragma once

#include "SnapshotCatalog.hpp"
#include <exception>
#include <functional>
#include <mutex>

namespace ngb {
class Provider {
public:
    using DiagnosticSink = std::function<void(const Json&, std::exception_ptr)>;
    using ExtensionHandler = std::function<Json(const std::string&, const Json&, const RequestCancelToken&)>;
    explicit Provider(SnapshotCatalog& catalog, ExtensionHandler extension = {}) : catalog_(catalog), extension_(std::move(extension)) {}
    Json Handle(const Json& request);
    std::string HandleEncoded(const Json& request);
    void CancelAll();
    void SetDiagnosticSink(DiagnosticSink sink) { std::lock_guard<std::mutex> lock(requestMutex_); diagnosticSink_ = std::move(sink); }
private:
    SnapshotCatalog& catalog_;
    const ExtensionHandler extension_;
    std::mutex requestMutex_;
    std::map<std::string, RequestCancelToken> requests_;
    DiagnosticSink diagnosticSink_;
    bool stopping_ = false;
    struct ModuleProjection {
        std::shared_ptr<const Snapshot> m_snapshot;
        const Json* m_module = nullptr;
        Json::Object m_scopeOverrides;
    };
    Json HandleRequest(const Json& request, std::string* encoded);
    Json Dispatch(const std::string& method, const Json& params, const Json& id, const RequestCancelToken& token, ModuleProjection* projection);
    void Diagnostic(const std::string& method, const Json& id, const Json& context, const std::string& code, const char* message, std::exception_ptr error, bool warning) noexcept;
};

// Reusable scope operations for snapshot extensions and alternate host adapters.
void ValidateModuleScope(const Snapshot& snapshot, const Json& params);
Json ScopedModule(const Snapshot& snapshot, const Json& params, const RequestCancelToken& token = {});
} // namespace ngb
