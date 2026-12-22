#pragma once
#include "WorkbenchBroker.h"

namespace ngb {
// A launch link grants read-only access to immutable IR, independent of any
// paired workbench page. It must never authorize another filesystem read.
class StartupIr {
    static constexpr long long ticketLifetime_ = 600000, readerIdle_ = 45000;
    static constexpr size_t maxReaders_ = 64, resultBytes_ = 256 * 1024 * 1024;
    using Frames = std::vector<std::shared_ptr<const std::string>>;
    std::mutex mutex_;
    std::map<std::string, Frames> snapshots_;
    std::map<std::string, long long> readers_;
    Json manifest_;
    const std::string token_ = WorkbenchToken();
    long long expires_ = 0;

    [[noreturn]] static void Deny() {
        throw WorkbenchError("ACCESS_DENIED", "Startup authorization expired or unavailable. Reopen the launch link.");
    }
    void Prune(long long now) {
        for (auto it = readers_.begin(); it != readers_.end();) {
            if (it->second <= now) it = readers_.erase(it);
            else ++it;
        }
        if (now >= expires_ && readers_.empty()) snapshots_.clear();
    }
    static void Collect(const std::shared_ptr<FileIrJob> &job, Frames &frames, size_t &total) {
        try {
            for (;;) {
                auto packet = job->ReadFrame(frames.size());
                if (packet.contains("pending")) continue;
                const auto &frame = packet.at("frame");
                auto wire = std::make_shared<const std::string>(frame.dump());
                total += wire->size();
                if (total > resultBytes_) throw WorkbenchError("FILE_LIMIT", "Startup IR is too large");
                frames.push_back(std::move(wire));
                if (frame.at("done")) break;
            }
        } catch (...) {
            job->Close();
            throw;
        }
        job->Close();
    }

  public:
    using Paths = std::map<std::string,fs::path>;
    StartupIr(const WorkbenchFiles &files, const Paths &paths, const Json &target)
        : manifest_({{"version",2}, {"target",target}, {"inputs",Json::object()}}) {
        const auto chunk = CommandCatalogue().at("inputTransfer").at("chunkBytes").get<size_t>();
        std::map<std::string, std::shared_ptr<WorkbenchInput>> inputs;
        uint64_t inputBytes = 0;
        for (const auto &[key, path] : paths) {
            if (path.empty()) continue;
            try {
                auto source = files.OpenInput(path, false, ordinaryInputBytes, chunk);
                inputBytes += source->Size();
                if (inputBytes > 24 * 1024 * 1024)
                    throw WorkbenchError("FILE_LIMIT", "Startup inputs exceed 24 MiB");
                inputs.emplace(key, std::move(source));
            } catch (const fs::filesystem_error &error) {
                throw WorkbenchError(WorkbenchFailure(error).at("error").at("code"),
                                     "Cannot open " + path.filename().string());
            }
        }
        const auto workers = std::make_shared<std::atomic<unsigned>>(0);
        size_t total = 0;
        for (const auto &[key, source] : inputs) {
            const auto kind = key == "cellConfig" ? "cell-config" : key;
            const auto id = WorkbenchToken();
            auto job = std::make_shared<FileIrJob>(workers, source, id, kind, false,
                                                  kind == "netlist" ? target : Json(nullptr));
            Collect(job, snapshots_[id], total);
            Json descriptor = {{"id",id},{"kind",kind},{"size",source->Size()},{"version",1},{"compressed",false}};
            if (kind == "netlist") descriptor["serverRef"] = WorkbenchToken();
            manifest_["inputs"][key] = {{"name",source->Name()},{"source",std::move(descriptor)}};
        }
        for (const auto &input : inputs) input.second->VerifyUnchanged();
    }
    // Called once, immediately before publishing the launch link.
    const std::string &Activate(long long now) {
        expires_ = now + ticketLifetime_;
        return token_;
    }
    static bool Handles(const Json &message) {
        const auto op = Field(message, "op");
        return op == "startup-open" || op == "startup-ir" || op == "startup-close";
    }
    void Expire(long long now) {
        std::lock_guard<std::mutex> lock(mutex_);
        Prune(now);
    }
    Json Handle(const Json &message, long long now) {
        if (!message.contains("version") || message.at("version") != 1)
            throw WorkbenchError("PROTOCOL_VERSION", "Expected protocol version 1");
        std::unique_lock<std::mutex> lock(mutex_);
        Prune(now);
        const auto op = Field(message, "op");
        if (op == "startup-open") {
            if (now >= expires_ || !message.contains("startupIr") || message.at("startupIr") != 1 ||
                Field(message, "token") != token_) Deny();
            if (readers_.size() >= maxReaders_)
                throw WorkbenchError("QUEUE_FULL", "Too many startup readers");
            auto manifest = manifest_;
            const auto access = WorkbenchToken();
            manifest["access"] = access;
            readers_.emplace(access, now + readerIdle_);
            return manifest;
        }
        const auto reader = readers_.find(Field(message, "access"));
        if (reader == readers_.end()) Deny();
        if (op == "startup-close") {
            readers_.erase(reader);
            Prune(now);
            return Json::object();
        }
        const auto input = snapshots_.find(Field(message, "inputId"));
        const auto index = message.find("index");
        if (op != "startup-ir" || input == snapshots_.end() || index == message.end() ||
            !index->is_number_integer() || index->get<uint64_t>() >= input->second.size()) Deny();
        const auto wire = input->second.at(index->get<size_t>());
        reader->second = now + readerIdle_;
        lock.unlock();
        return {{"frame", Json::parse(*wire)}};
    }
};
} // namespace ngb
