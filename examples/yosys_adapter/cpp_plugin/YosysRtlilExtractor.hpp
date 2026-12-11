#pragma once

#include "SnapshotModel.hpp"
#include <stdexcept>
#include <string>

namespace Yosys { namespace RTLIL { struct Design; } }

namespace ngb {

class ExtractionError : public std::runtime_error {
public:
    std::string m_code;
    ExtractionError(std::string code, const char* message)
        : std::runtime_error(message), m_code(std::move(code)) {}
};

// Main-thread-only adapter. No RTLIL pointer is retained by the returned value.
Snapshot ExtractYosysDesign(Yosys::RTLIL::Design* design, const std::string& sourcePass);

} // namespace ngb
