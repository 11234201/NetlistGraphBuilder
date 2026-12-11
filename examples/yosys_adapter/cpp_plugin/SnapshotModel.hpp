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

// Copying a large immutable DTO is part of the read operation, not an
// uncancellable prelude to it. Check at bounded value intervals before growing
// the candidate. A cancelled copy never modifies its published source.
inline Json CopyJsonChecked(const Json& value, const RequestCancelToken& token) {
    CheckCancelled(token);
    std::size_t visited = 0;
    const auto copy = [&](const auto& self, const Json& input) -> Json {
        if ((++visited & 63) == 0) CheckCancelled(token);
        if (input.IsArray()) {
            Json::Array result; result.reserve(input.AsArray().size());
            for (const auto& item : input.AsArray()) result.push_back(self(self, item));
            return result;
        }
        if (input.IsObject()) {
            Json::Object result;
            for (const auto& entry : input.AsObject()) result.emplace(entry.first, self(self, entry.second));
            return result;
        }
        return input;
    };
    auto result = copy(copy, value);
    CheckCancelled(token);
    return result;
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
inline Json Strings(const std::vector<std::string>& values, const RequestCancelToken& token = {}) {
    CheckCancelled(token);
    Json::Array result; result.reserve(values.size());
    for (const auto& value : values) { if ((result.size() & 63) == 0) CheckCancelled(token); result.emplace_back(value); }
    return result;
}
inline Json SnapshotInfo(const Snapshot& snapshot, const RequestCancelToken& token = {}) {
    CheckCancelled(token);
    Json::Object info;
    info.emplace("designId", snapshot.m_designId); info.emplace("sourceRevision", snapshot.m_revision);
    info.emplace("topModules", Strings(snapshot.m_topModules, token));
    info.emplace("moduleCount", std::uint64_t(snapshot.m_modules.size())); info.emplace("updatedAt", snapshot.m_updatedAt);
    return info;
}

} // namespace ngb
