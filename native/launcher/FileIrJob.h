#pragma once
#include "WorkbenchFiles.h"
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <csignal>
#include <mutex>
#include <poll.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <thread>

namespace ngb {
// Each parser has one private full-duplex stream. Nothing outside the broker
// knows the authorised path or receives a copy of the open input descriptor.
class FileIrProcess {
    int socket_ = -1;
    pid_t child_ = -1;
    std::mutex &mutex_;
    pid_t &live_;

    [[noreturn]] static void Exec(int stream, pid_t parent, long descriptorLimit) {
        // Other threads may hold libc/C++ locks. Use only syscall wrappers and
        // async-signal-safe functions until exec, even on the error paths.
        if (prctl(PR_SET_PDEATHSIG, SIGKILL) < 0 || getppid() != parent ||
            fcntl(stream, F_SETFD, 0) < 0 || dup2(stream, STDIN_FILENO) < 0 ||
            dup2(stream, STDOUT_FILENO) < 0) _exit(127);
        const int quiet = open("/dev/null", O_WRONLY);
        if (quiet < 0 || dup2(quiet, STDERR_FILENO) < 0) _exit(127);
#ifdef SYS_close_range
        if (syscall(SYS_close_range, 3U, ~0U, 0U) < 0)
#endif
            for (int descriptor = 3; descriptor < descriptorLimit; ++descriptor) close(descriptor);
        char name[] = "ngb", arg[] = "--internal-file-ir";
        char *args[] = {name, arg, nullptr};
        execv("/proc/self/exe", args);
        _exit(127);
    }

  public:
    FileIrProcess(std::mutex &mutex, pid_t &live) : mutex_(mutex), live_(live) {
        int pair[2];
        const auto parent = getpid();
        const auto maxDescriptors = sysconf(_SC_OPEN_MAX);
        if (maxDescriptors < 0 || socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair))
            throw WorkbenchError("INPUT_WORKER_EXIT", "Cannot open the file parser stream");
        child_ = fork();
        if (!child_) Exec(pair[1], parent, maxDescriptors);
        close(pair[1]);
        if (child_ < 0) {
            close(pair[0]);
            throw WorkbenchError("INPUT_WORKER_EXIT", "Cannot start the file parser");
        }
        socket_ = pair[0];
        std::lock_guard<std::mutex> lock(mutex_);
        live_ = child_;
    }
    FileIrProcess(const FileIrProcess &) = delete;
    FileIrProcess &operator=(const FileIrProcess &) = delete;
    ~FileIrProcess() {
        close(socket_);
        if (child_ > 0) {
            {
                std::lock_guard<std::mutex> lock(mutex_);
                live_ = -1;
            }
            kill(child_, SIGKILL);
            while (waitpid(child_, nullptr, 0) < 0 && errno == EINTR) {}
        }
    }
    int Stream() const { return socket_; }
    bool Exited() {
        // Cancellation may signal this PID during a slow filesystem read.
        // Retire it under the same mutex as non-blocking waitpid to prevent
        // a signal from ever targeting a reused PID.
        std::lock_guard<std::mutex> lock(mutex_);
        int status;
        const auto result = waitpid(child_, &status, WNOHANG);
        if (result == 0 || (result < 0 && errno == EINTR)) return false;
        live_ = child_ = -1;
        if (result < 0 || !WIFEXITED(status) || WEXITSTATUS(status))
            throw WorkbenchError("INPUT_WORKER_EXIT", "File parser did not exit successfully");
        return true;
    }
};

class FileIrJob : public std::enable_shared_from_this<FileIrJob> {
    static constexpr size_t frameBytes_ = 256 * 1024;
    static constexpr auto idle_ = std::chrono::seconds(45);
    using Clock = std::chrono::steady_clock;
    std::shared_ptr<std::atomic<unsigned>> active_;
    std::shared_ptr<WorkbenchInput> source_;
    std::string id_, name_, kind_;
    bool compressed_;
    Json target_;
    std::mutex mutex_;
    pid_t live_ = -1;
    std::condition_variable changed_;
    Clock::time_point deadline_;
    bool started_ = false, closed_ = false, waiting_ = false;
    uint64_t next_ = 0;
    Json progress_ = {{"phase", "read"}, {"bytes", 0}};
    std::shared_ptr<Json> previous_, ready_;
    std::exception_ptr failure_;

    static void Check(bool valid) {
        if (!valid) throw WorkbenchError("INVALID_IR", "Invalid file parser output");
    }
    static Json Diagnostic(const Json &error, unsigned depth = 0, bool location = false) {
        Json clean = Json::object();
        const std::initializer_list<const char *> details = {"file", "severity", "message", "code", "objectId"};
        const std::initializer_list<const char *> summary = {"name", "message", "code", "stack"};
        for (const auto *key : location ? details : summary) {
            const auto field = error.find(key);
            if (field == error.end() || !field->is_string()) continue;
            auto text = field->get<std::string>();
            // QuickJS uses module names. Do not forward an absolute file URL
            // if a future runtime produces one instead.
            for (auto pos = text.find("file:///"); pos != std::string::npos; pos = text.find("file:///")) {
                auto end = text.find("/src/", pos + 8);
                if (end == std::string::npos) end = text.find_first_of("\r\n ", pos + 8);
                text.replace(pos, end - pos, "ngb:");
            }
            if (text.size() > 8192) {
                size_t cut = 8192;
                while ((text[cut] & 0xc0) == 0x80) --cut;
                text.resize(cut);
            }
            clean[key] = std::move(text);
        }
        for (const auto *key : {"line", "column"})
            if (error.contains(key) && error.at(key).is_number_unsigned()) clean[key] = error.at(key);
        if (location) {
            if (clean.contains("file") && clean.at("file").get<std::string>().find_first_of("/\\") != std::string::npos)
                clean.erase("file");
            for (const auto *key : {"inputCount", "work", "limit", "nodes"})
                if (error.contains(key) && error.at(key).is_number_unsigned()) clean[key] = error.at(key);
            if (error.contains("objectId") && error.at("objectId").is_null()) clean["objectId"] = nullptr;
            return clean;
        }
        if (error.contains("diagnostic") && error.at("diagnostic").is_object())
            clean["diagnostic"] = Diagnostic(error.at("diagnostic"), depth, true);
        if (depth < 3 && error.contains("cause") && error.at("cause").is_object())
            clean["cause"] = Diagnostic(error.at("cause"), depth + 1);
        return clean;
    }
    void CheckActive() const {
        if (closed_) throw WorkbenchError("CANCELLED", "File import cancelled");
        if (failure_) std::rethrow_exception(failure_);
        if (started_ && Clock::now() >= deadline_) throw WorkbenchError("INPUT_EXPIRED", "File transfer expired");
    }
    void FailLocked(std::exception_ptr error) {
        // A failed publication check can interrupt the producer. Its later
        // pipe/exit error must not replace the original filesystem failure.
        if (!failure_) failure_ = std::move(error);
        ready_.reset();
        previous_.reset();
        if (live_ > 0) kill(live_, SIGKILL);
        changed_.notify_all();
    }
    void Publish(Json frame) {
        auto packet = std::make_shared<Json>(std::move(frame));
        std::unique_lock<std::mutex> lock(mutex_);
        CheckActive();
        ready_ = std::move(packet);
        changed_.notify_all();
        // Backpressure: leave further bytes in the bounded kernel buffer.
        while (ready_) {
            CheckActive();
            changed_.wait_until(lock, deadline_);
        }
    }

    struct Transfer {
        size_t m_index = 0, m_total = 0;
        Json m_final;
    };
    void Receive(const std::string &line, Transfer &state, bool complete) {
        Check(state.m_final.is_null() && !line.empty());
        auto packet = Json::parse(line, [](int depth, Json::parse_event_t, Json &) {
            Check(depth < 16);
            return true;
        }, false);
        Check(packet.is_object() && packet.size() == 1);
        if (packet.contains("error")) {
            Check(packet.at("error").is_object());
            auto detail = Diagnostic(packet.at("error"));
            if (detail.value("code", "").empty()) detail["code"] = "INPUT_PARSE_FAILED";
            if (detail.value("message", "").empty()) detail["message"] = "File parser failed";
            WorkbenchError error(detail.at("code"), detail.at("message"));
            error.m_inputDiagnostic = std::move(detail);
            throw error;
        }
        if (packet.contains("progress")) {
            const auto &update = packet.at("progress");
            Check(update.is_object() && update.contains("phase") &&
                  (update.at("phase") == "read" || update.at("phase") == "parse"));
            Json safe = {{"phase", update.at("phase")}};
            for (const auto *field : {"bytes", "retainedBytes"}) {
                if (!update.contains(field)) continue;
                const auto max = std::string(field) == "bytes" ? (16ULL << 30) : (64ULL << 20);
                Check(update.at(field).is_number_unsigned() && update.at(field).get<uint64_t>() <= max);
                safe[field] = update.at(field);
            }
            std::lock_guard<std::mutex> lock(mutex_);
            progress_ = std::move(safe);
            return;
        }
        Check(complete && packet.contains("frame") && line.size() <= frameBytes_ + 10);
        auto &frame = packet.at("frame");
        Check(frame.is_object() && frame.size() == 8 && frame.contains("id") && frame.at("id") == id_ &&
              frame.contains("kind") && frame.at("kind") == kind_ &&
              frame.contains("version") && frame.at("version").is_number_unsigned() && frame.at("version") == 1 &&
              frame.contains("index") && frame.at("index").is_number_unsigned() && frame.at("index") == state.m_index &&
              frame.contains("done") && frame.at("done").is_boolean() &&
              frame.contains("byteLength") && frame.at("byteLength").is_number_unsigned() &&
              frame.at("byteLength") > 0 && frame.at("byteLength") <= frameBytes_ &&
              frame.contains("checksum") && frame.at("checksum").is_number_unsigned() && frame.at("checksum") <= UINT32_MAX &&
              frame.contains("tokens") && frame.at("tokens").is_array() &&
              !frame.at("tokens").empty() && frame.at("tokens").size() <= 16384);
        state.m_total += line.size() - 10;
        Check(++state.m_index <= 8192 && state.m_total <= (256U << 20));
        // A syntactically complete last frame is still provisional until the
        // child closes its output, consumes all input and exits successfully.
        if (frame.at("done")) state.m_final = std::move(frame);
        else Publish(std::move(frame));
    }
    void CheckRunning() {
        std::lock_guard<std::mutex> lock(mutex_);
        CheckActive();
    }
    void Run() {
        const auto source = source_;
        Json descriptor = {{"version",1}, {"kind",kind_}, {"id", id_}, {"name", name_},
                           {"size",source->Size()}, {"compressed",compressed_}};
        if (kind_ == "netlist" && target_.is_object()) descriptor["target"] = target_;
        std::string outgoing = descriptor.dump() + '\n';
        if (outgoing.size() >= 65536) throw WorkbenchError("INVALID_INPUT_SOURCE", "File descriptor too long");
        CheckRunning();
        FileIrProcess child(mutex_, live_);
        std::string line;
        uint64_t offset = 0;
        size_t sent = 0;
        bool writing = true, complete = false;
        Transfer state;
        // Interleave both directions. A parser can report progress or a syntax
        // error before it has consumed a whole gzip member.
        for (;;) {
            CheckRunning();
            pollfd event{child.Stream(), static_cast<short>(POLLIN | (writing ? POLLOUT : 0)), 0};
            const int count = poll(&event, 1, 50);
            if (!count || (count < 0 && errno == EINTR)) continue;
            if (count < 0 || (event.revents & POLLNVAL))
                throw WorkbenchError("INPUT_WORKER_EXIT", "File parser stream failed");
            if (event.revents & (POLLIN | POLLERR | POLLHUP)) {
                char buffer[16384];
                const auto bytes = recv(child.Stream(), buffer, sizeof(buffer), MSG_DONTWAIT);
                if (bytes < 0 && (errno == EAGAIN || errno == EINTR)) continue;
                if (bytes < 0) throw WorkbenchError("INPUT_WORKER_EXIT", "File parser output unavailable");
                if (!bytes) break;
                for (ssize_t i = 0; i < bytes; ++i) {
                    if (buffer[i] == '\n') {
                        Receive(line, state, complete);
                        line.clear();
                    } else {
                        Check(line.size() < frameBytes_ + 128);
                        line += buffer[i];
                    }
                }
            }
            if (writing && (event.revents & POLLOUT)) {
                if (sent == outgoing.size()) {
                    outgoing = source->ReadBytes(offset);
                    Check(!outgoing.empty());
                    offset += outgoing.size();
                    sent = 0;
                }
                const auto bytes = send(child.Stream(), outgoing.data() + sent, outgoing.size() - sent,
                                        MSG_DONTWAIT | MSG_NOSIGNAL);
                if (bytes < 0 && (errno == EAGAIN || errno == EINTR)) continue;
                if (bytes <= 0) {
                    // The child may already have sent an error packet.
                    writing = false;
                    continue;
                }
                sent += bytes;
                if (sent == outgoing.size() && offset == source->Size()) {
                    complete = shutdown(child.Stream(), SHUT_WR) == 0;
                    writing = false;
                }
            }
        }
        while (!child.Exited()) {
            CheckRunning();
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
        }
        Check(complete && line.empty() && !state.m_final.is_null());
        Publish(std::move(state.m_final));
    }
    void Start() {
        if (active_->fetch_add(1) >= 4) {
            --*active_;
            throw WorkbenchError("QUEUE_FULL", "All file parsers are busy");
        }
        try {
            std::thread([self = shared_from_this()] {
                try { self->Run(); }
                catch (...) {
                    std::lock_guard<std::mutex> lock(self->mutex_);
                    self->FailLocked(std::current_exception());
                }
                std::shared_ptr<WorkbenchInput> released;
                {
                    std::lock_guard<std::mutex> lock(self->mutex_);
                    released = std::move(self->source_);
                }
                released.reset();
                --*self->active_;
            }).detach();
            started_ = true;
        } catch (...) {
            --*active_;
            throw WorkbenchError("INPUT_WORKER_EXIT", "Cannot start file parser task");
        }
    }

  public:
    FileIrJob(std::shared_ptr<std::atomic<unsigned>> active, std::shared_ptr<WorkbenchInput> source,
              std::string id, std::string kind, bool compressed, Json target = nullptr)
        : active_(std::move(active)), source_(std::move(source)), id_(std::move(id)),
          name_(source_->Name()), kind_(std::move(kind)), compressed_(compressed), target_(std::move(target)) {}
    const std::string &Name() const { return name_; }
    // The pump enforces its own deadline up to final delivery. Afterwards the
    // page can remain online without acknowledging or ever pulling again.
    void ExpireReplay(Clock::time_point now) {
        std::lock_guard<std::mutex> lock(mutex_);
        if (previous_ && previous_->at("done") && now >= deadline_) {
            previous_.reset();
            deadline_ = Clock::time_point::min();
        }
    }
    // Called from cancellation/ack while the registry is locked. Only signal
    // the worker. Reads, process teardown and waitpid run outside that lock.
    void Close() {
        std::lock_guard<std::mutex> lock(mutex_);
        closed_ = true;
        if (live_ > 0) kill(live_, SIGKILL);
        changed_.notify_all();
    }
    Json ReadFrame(uint64_t index) {
        std::unique_lock<std::mutex> lock(mutex_);
        CheckActive();
        if (previous_ && previous_->at("index") == index) {
            const auto replay = previous_;
            lock.unlock();
            return {{"frame", *replay}};
        }
        if (waiting_) throw WorkbenchError("INVALID_STATE", "File result unavailable");
        if (index != next_ || (previous_ && previous_->at("done")))
            throw WorkbenchError("INVALID_ARGUMENT", "Unexpected result frame index");
        deadline_ = Clock::now() + idle_;
        if (!started_) Start();
        waiting_ = true;
        changed_.wait_for(lock, std::chrono::milliseconds(500), [&] { return closed_ || failure_ || ready_; });
        waiting_ = false;
        CheckActive();
        if (!ready_) return {{"pending",true}, {"progress", progress_}};
        if (!next_ || ready_->at("done")) {
            const auto source = source_;
            std::exception_ptr verification;
            waiting_ = true;
            lock.unlock();
            try { source->VerifyUnchanged(); }
            catch (...) { verification = std::current_exception(); }
            lock.lock();
            waiting_ = false;
            if (verification && !closed_) FailLocked(verification);
            CheckActive();
        }
        auto result = previous_ = std::move(ready_);
        ++next_;
        changed_.notify_all();
        lock.unlock();
        return {{"frame", *result}};
    }
};
} // namespace ngb
