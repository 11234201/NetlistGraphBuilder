#pragma once

#include "SnapshotModel.hpp"
#include <algorithm>
#include <deque>
#include <mutex>
#include <set>

namespace ngb {

class SnapshotCatalog {
public:
    explicit SnapshotCatalog(std::size_t maxSnapshots = 8, std::size_t maxBytes = 256 * 1024 * 1024)
        : maxSnapshots_(maxSnapshots), maxBytes_(maxBytes) {
        if (maxSnapshots < 1 || maxSnapshots > 128 || maxBytes < 1024) throw std::invalid_argument("Invalid snapshot retention budget");
    }
    std::uint64_t Publish(Snapshot snapshot) {
        // Serialize publishers separately: readers never wait for DTO preparation.
        std::lock_guard<std::mutex> publishing(publishMutex_);
        if (snapshot.m_modules.empty() || snapshot.m_topModules.empty())
            throw ProviderError("OBJECT_NOT_FOUND", "Cannot publish an empty design", "SnapshotCatalog::Publish");
        std::set<std::string> tops;
        for (const auto& top : snapshot.m_topModules) {
            if (!snapshot.m_modules.count(top)) throw ProviderError("OBJECT_NOT_FOUND", "Snapshot top module is unavailable", "SnapshotCatalog::Publish");
            if (!tops.insert(top).second) throw std::invalid_argument("Duplicate snapshot top module");
        }
        if (snapshot.m_modules.size() > 100000 || snapshot.m_topModules.size() > 100000 || snapshot.m_designId.empty() ||
            Json::TextLength(snapshot.m_designId) > 65536 || Json::TextLength(snapshot.m_sourcePass) > 256 || snapshot.m_derivation.size() > 16)
            throw ProviderError("BUDGET_EXCEEDED", "Snapshot metadata exceeds protocol budgets", "SnapshotCatalog::Publish");
        for (const auto& step : snapshot.m_derivation) if (step.empty() || Json::TextLength(step) > 256)
            throw ProviderError("BUDGET_EXCEEDED", "Snapshot derivation exceeds protocol budgets", "SnapshotCatalog::Publish");
        std::shared_ptr<const Snapshot> previous;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (currentRevision_ >= std::uint64_t(Json::MaxInteger)) throw ProviderError("BUDGET_EXCEEDED", "Revision space exhausted", "SnapshotCatalog::Publish");
            snapshot.m_revision = currentRevision_ + 1;
            if (!snapshots_.empty()) previous = snapshots_.back();
        }
        if (snapshot.m_updatedAt.empty()) snapshot.m_updatedAt = UtcNow();
        auto metadata = SnapshotInfo(snapshot);
        metadata["sourcePass"] = snapshot.m_sourcePass; metadata["derivation"] = Strings(snapshot.m_derivation); metadata["rawProcessCount"] = std::uint64_t(snapshot.m_rawProcessCount);
        try { (void)metadata.Dump(); }
        catch (const std::invalid_argument&) { throw ProviderError("BUDGET_EXCEEDED", "Snapshot metadata exceeds JSON budgets", "SnapshotCatalog::Publish"); }
        snapshot.m_estimatedBytes = sizeof(Snapshot) + metadata.EstimatedBytes();
        for (auto& entry : snapshot.m_modules) {
            entry.second["sourceRevision"] = snapshot.m_revision;
            entry.second["designId"] = snapshot.m_designId;
            // Validate the final stamped module before making it visible.
            try { (void)entry.second.Dump(); }
            catch (const std::invalid_argument&) { throw ProviderError("BUDGET_EXCEEDED", "Module exceeds JSON response budgets", "SnapshotCatalog::Publish"); }
            // Compare only the same module of the last committed design.
            // The publish mutex stabilizes the predecessor; readers do not
            // wait for comparisons, reclamation, or DTO preparation.
            const Json* prior = nullptr;
            if (previous && previous->m_designId == snapshot.m_designId) {
                const auto found = previous->m_modules.find(entry.first);
                if (found != previous->m_modules.end()) prior = &found->second;
            }
            entry.second.FreezeArrays(prior);
            // Retention remains a logical, per-revision budget. Sharing does
            // not buy extra revisions or bypass the single-snapshot cap.
            snapshot.m_estimatedBytes += entry.first.size() + entry.second.EstimatedBytes();
        }
        if (snapshot.m_estimatedBytes > maxBytes_) throw ProviderError("BUDGET_EXCEEDED", "Snapshot exceeds the retention byte budget", "SnapshotCatalog::Publish");
        const auto published = std::make_shared<const Snapshot>(std::move(snapshot));
        std::vector<std::shared_ptr<const Snapshot>> retired;
        retired.reserve(maxSnapshots_ + 1);
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (!snapshots_.empty() && snapshots_.back()->m_designId != published->m_designId)
                throw ProviderError("OBJECT_NOT_FOUND", "Snapshot design identity cannot change", "SnapshotCatalog::Publish");
            snapshots_.push_back(published); bytes_ += published->m_estimatedBytes;
            currentRevision_ = published->m_revision;
            while (snapshots_.size() > maxSnapshots_ || bytes_ > maxBytes_) {
                bytes_ -= snapshots_.front()->m_estimatedBytes;
                retired.push_back(std::move(snapshots_.front())); snapshots_.pop_front();
            }
        }
        // Potentially large snapshot destruction occurs after releasing the catalogue lock.
        return published->m_revision;
    }
    std::shared_ptr<const Snapshot> Acquire(std::uint64_t revision = 0) const {
        std::lock_guard<std::mutex> lock(mutex_);
        if (busy_) throw ProviderError("PROVIDER_BUSY", "Host is publishing a snapshot; retry the read-only request", "SnapshotCatalog::Acquire");
        // Only successful commits consume a revision and only the oldest
        // handles retire, so retained revisions form a contiguous suffix.
        if (revision == 0) revision = currentRevision_;
        if (revision > currentRevision_ || currentRevision_ - revision >= snapshots_.size())
            throw ProviderError("STALE_REVISION", "Requested snapshot is unavailable", "SnapshotCatalog::Acquire");
        if (revision == currentRevision_) return snapshots_.back();
        return snapshots_[snapshots_.size() - 1 - (currentRevision_ - revision)];
    }
    std::vector<std::shared_ptr<const Snapshot>> List() const {
        std::lock_guard<std::mutex> lock(mutex_);
        if (busy_) throw ProviderError("PROVIDER_BUSY", "Host is publishing a snapshot; retry the read-only request", "SnapshotCatalog::List");
        return {snapshots_.begin(), snapshots_.end()};
    }
    std::uint64_t CurrentRevision() const { std::lock_guard<std::mutex> lock(mutex_); return currentRevision_; }
    void SetBusy(bool busy) { std::lock_guard<std::mutex> lock(mutex_); busy_ = busy; }
    bool IsBusy() const { std::lock_guard<std::mutex> lock(mutex_); return busy_; }
    std::size_t RetainedBytes() const { std::lock_guard<std::mutex> lock(mutex_); return bytes_; }

    class WriteGuard {
    public:
        explicit WriteGuard(SnapshotCatalog& catalog) : catalog_(catalog) { catalog_.SetBusy(true); }
        ~WriteGuard() { catalog_.SetBusy(false); }
        WriteGuard(const WriteGuard&) = delete;
        WriteGuard& operator=(const WriteGuard&) = delete;
    private:
        SnapshotCatalog& catalog_;
    };
private:
    const std::size_t maxSnapshots_, maxBytes_;
    mutable std::mutex mutex_;
    std::mutex publishMutex_;
    std::deque<std::shared_ptr<const Snapshot>> snapshots_;
    std::uint64_t currentRevision_ = 0;
    std::size_t bytes_ = 0;
    bool busy_ = false;
};

} // namespace ngb
