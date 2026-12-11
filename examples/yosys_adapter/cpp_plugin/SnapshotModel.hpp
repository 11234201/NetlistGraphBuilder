#pragma once

#include "Json.hpp"
#include <atomic>
#include <ctime>
#include <memory>
#include <stdexcept>

namespace ngb {

class ProviderError : public std::runtime_error {
public:
    ProviderError(std::string code, std::string message, const char* location = "Provider")
        : std::runtime_error(std::move(message)), m_code(std::move(code)), m_location(location) {}
    std::string m_code;
    std::string m_location;
};

using RequestCancelToken = std::shared_ptr<std::atomic<bool>>;
inline void CheckCancelled(const RequestCancelToken& token) {
    if (token && token->load(std::memory_order_relaxed)) throw ProviderError("CANCELLED", "Read-only request cancelled", "CheckCancelled");
}

struct Snapshot {
    std::string m_designId = "yosys-design";
    std::uint64_t m_revision = 0;
    std::vector<std::string> m_topModules;
    std::map<std::string, Json> m_modules;
    std::string m_sourcePass;
    std::size_t m_rawProcessCount = 0;
    std::vector<std::string> m_derivation;
    std::string m_updatedAt;
    std::size_t m_estimatedBytes = 0;
};

inline std::string UtcNow() {
    const auto now = std::time(nullptr);
    std::tm utc{};
    gmtime_r(&now, &utc);
    char text[32]; std::strftime(text, sizeof(text), "%Y-%m-%dT%H:%M:%SZ", &utc);
    return text;
}
inline Json Strings(const std::vector<std::string>& values) {
    Json::Array result; for (const auto& value : values) result.emplace_back(value); return result;
}
inline Json SnapshotInfo(const Snapshot& snapshot) {
    return Json::Object{{"designId", snapshot.m_designId}, {"sourceRevision", snapshot.m_revision},
        {"topModules", Strings(snapshot.m_topModules)}, {"moduleCount", std::uint64_t(snapshot.m_modules.size())}, {"updatedAt", snapshot.m_updatedAt}};
}

} // namespace ngb
