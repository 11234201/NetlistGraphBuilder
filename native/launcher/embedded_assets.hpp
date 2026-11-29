#pragma once

#include <cstddef>
#include <string>

namespace ngb {

struct EmbeddedAsset {
    const char* route;
    const unsigned char* data;
    std::size_t size;
    const unsigned char* m_gzipData = nullptr;
    std::size_t m_gzipSize = 0;
    const char* m_etag = nullptr;
    const char* m_gzipEtag = nullptr;
};

const EmbeddedAsset* findEmbeddedAsset(const std::string& route);

}  // namespace ngb
