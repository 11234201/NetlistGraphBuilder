#pragma once

#include <chrono>
#include <future>
#include <iostream>
#include <stdexcept>

namespace ngb::test {
using CancelClock = std::chrono::steady_clock;
constexpr auto CancelLimit = std::chrono::milliseconds(100);
constexpr bool WithinLimit(CancelClock::duration elapsed) { return elapsed <= CancelLimit; }
static_assert(WithinLimit(CancelLimit));
static_assert(!WithinLimit(CancelLimit + CancelClock::duration{1}));

template<class T>
T AwaitCancellation(std::future<T>& response, CancelClock::time_point sentAt, const char* operation) {
    if (response.wait_until(sentAt + CancelLimit) != std::future_status::ready)
        throw std::runtime_error(std::string(operation) + " timed out after 100 ms");
    auto result = response.get();
    const auto elapsed = CancelClock::now() - sentAt;
    std::cout << operation << " cancellation_ms=" << std::chrono::duration<double, std::milli>(elapsed).count() << '\n';
    if (!WithinLimit(elapsed)) throw std::runtime_error(std::string(operation) + " exceeded 100 ms");
    return result;
}
} // namespace ngb::test
