#include "SnapshotCatalog.hpp"
#include <atomic>
#include <chrono>
#include <cstdlib>
#include <future>
#include <iostream>
#include <thread>

namespace {
using namespace ngb;
using Clock = std::chrono::steady_clock;

Snapshot Fixture() {
    Snapshot snapshot;
    snapshot.m_designId = "catalog-latency";
    snapshot.m_topModules = {"top"};
    snapshot.m_modules.emplace("top", Json::Object{{"canonicalId", "top"}});
    return snapshot;
}

void MeasureAcquire() {
    SnapshotCatalog catalog(16);
    for (unsigned i = 0; i < 16; ++i) catalog.Publish(Fixture());
    std::vector<Clock::duration> samples;
    samples.reserve(100000);
    std::atomic<bool> stop{false};
    auto publisher = std::async(std::launch::async, [&] {
        while (!stop.load()) catalog.Publish(Fixture());
    });
    std::uint64_t first = 0, last = 0;
    try {
        for (unsigned i = 0; i < 100000; ++i) {
            // End before the handle is destroyed. Full Acquire (including
            // waiting and unlock) is an upper bound on this reader's lock hold.
            const auto begin = Clock::now();
            const auto handle = catalog.Acquire();
            const auto elapsed = Clock::now() - begin;
            samples.push_back(elapsed);
            if (i == 0) first = handle->m_revision;
            last = handle->m_revision;
            if (i % 256 == 0) std::this_thread::yield();
        }
    } catch (...) {
        stop = true;
        throw;
    }
    stop = true;
    publisher.get();
    std::sort(samples.begin(), samples.end());
    const auto p50 = samples[samples.size() / 2 - 1], p95 = samples[samples.size() * 95 / 100 - 1];
    double load[3]{};
    if (getloadavg(load, 3) != 3) throw std::runtime_error("Missing system load");
    const auto micros = [](auto elapsed) { return std::chrono::duration<double, std::micro>(elapsed).count(); };
    std::cout << "Catalog.Acquire readers=1 publishers=1 samples=" << samples.size() << " publishes=" << last - first
              << " cpus=" << std::thread::hardware_concurrency() << " load=" << load[0] << "/" << load[1] << "/" << load[2]
              << " p50_us=" << micros(p50) << " p95_us=" << micros(p95) << " max_us=" << micros(samples.back()) << '\n';
    if (last <= first) throw std::runtime_error("Missing publication during measurement");
    if (p95 >= std::chrono::microseconds(10)) throw std::runtime_error("Acquire p95 must be below 10 us");
}
} // namespace

int main() {
    try { MeasureAcquire(); return 0; }
    catch (const std::exception& error) { std::cerr << "CatalogLockTests failed: " << error.what() << '\n'; return 1; }
}
