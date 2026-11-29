#pragma once

#include <algorithm>
#include <cctype>
#include <map>
#include <sstream>
#include <string>

namespace ngb {

inline std::string TrimHeader(const std::string& value) {
    const auto begin = value.find_first_not_of(" \t\r\n");
    if (begin == std::string::npos) return "";
    return value.substr(begin, value.find_last_not_of(" \t\r\n") - begin + 1);
}

inline std::string LowerHeader(std::string value) {
    std::transform(value.begin(), value.end(), value.begin(), [](unsigned char c) { return std::tolower(c); });
    return value;
}

inline std::map<std::string, std::string> ReadRepresentationHeaders(const std::string& request) {
    std::istringstream input(request);
    std::map<std::string, std::string> headers;
    std::string line;
    std::getline(input, line);
    while (std::getline(input, line) && !TrimHeader(line).empty()) {
        const auto colon = line.find(':');
        if (colon == std::string::npos) continue;
        const auto name = LowerHeader(TrimHeader(line.substr(0, colon)));
        if (name != "accept-encoding" && name != "if-none-match") continue;
        if (headers.count(name)) headers[name] += ",";
        headers[name] += TrimHeader(line.substr(colon + 1));
    }
    return headers;
}

inline double EncodingQuality(const std::string& value) {
    if (value.empty() || (value[0] != '0' && value[0] != '1')) return 0;
    if (value.size() == 1) return value[0] - '0';
    if (value[1] != '.' || value.size() > 5) return 0;
    for (std::size_t index = 2; index < value.size(); ++index)
        if (!std::isdigit(static_cast<unsigned char>(value[index])) || (value[0] == '1' && value[index] != '0')) return 0;
    return std::stod(value);
}

// Empty result means neither representation is acceptable (HTTP 406).
inline std::string ResponseEncoding(const std::string& header, std::size_t size) {
    std::map<std::string, double> values;
    std::istringstream input(LowerHeader(header));
    std::string part;
    while (std::getline(input, part, ',')) {
        std::istringstream parameters(part);
        std::string name, parameter;
        std::getline(parameters, name, ';'); name = TrimHeader(name);
        if (name.empty()) continue;
        double quality = 1;
        while (std::getline(parameters, parameter, ';')) {
            const auto equals = parameter.find('=');
            if (equals != std::string::npos && TrimHeader(parameter.substr(0, equals)) == "q")
                quality = EncodingQuality(TrimHeader(parameter.substr(equals + 1)));
        }
        values[name] = quality;
    }
    const double zipped = values.count("gzip") ? values["gzip"] : values.count("*") ? values["*"] : 0;
    const double identity = values.count("identity") ? values["identity"] :
        values.count("*") && values["*"] == 0 ? 0 : 1;
    if (zipped > 0 && (size >= 1024 || identity == 0) && (!values.count("identity") || zipped >= identity)) return "gzip";
    return identity > 0 ? "identity" : zipped > 0 ? "gzip" : "";
}

inline bool MatchesEtag(const std::string& header, const std::string& etag) {
    const auto weak = [](const std::string& value) { return value.compare(0, 2, "W/") == 0 ? value.substr(2) : value; };
    std::istringstream input(header);
    std::string candidate;
    while (std::getline(input, candidate, ',')) {
        candidate = TrimHeader(candidate);
        if (candidate == "*" || weak(candidate) == weak(etag)) return true;
    }
    return false;
}

} // namespace ngb
