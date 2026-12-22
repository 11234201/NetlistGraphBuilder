#pragma once
#include "../vendor/nlohmann/json.hpp"
#include <filesystem>
#include <fstream>
#include <fcntl.h>
#include <unistd.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <array>
#include <set>
#include <memory>
#include <cstdint>

namespace ngb {
using Json = nlohmann::json;
namespace fs = std::filesystem;
inline constexpr auto ordinaryInputBytes = 16 * 1024 * 1024;
struct WorkbenchError : std::runtime_error {
    std::string m_code;
    Json m_files, m_inputDiagnostic;
    explicit WorkbenchError(std::string code, std::string message)
        : std::runtime_error(message), m_code(std::move(code)) {}
};
inline WorkbenchError WorkbenchRandomFailure(int errorNumber) {
    return WorkbenchError("RANDOM_FAILED", "Cannot initialize workbench identity: " +
        std::error_code(errorNumber, std::generic_category()).message());
}
inline void ReadWorkbenchRandomDevice(unsigned char *bytes, size_t count) {
    // Older kernels may lack getrandom. /dev/random also waits for entropy at boot.
    int descriptor;
    do {
        descriptor = open("/dev/random", O_RDONLY | O_CLOEXEC);
    } while (descriptor < 0 && errno == EINTR);
    if (descriptor < 0)
        throw WorkbenchRandomFailure(errno);
    while (count > 0) {
        const auto size = read(descriptor, bytes, count);
        if (size < 0 && errno == EINTR)
            continue;
        if (size <= 0) {
            const int errorNumber = size < 0 ? errno : EIO;
            close(descriptor);
            throw WorkbenchRandomFailure(errorNumber);
        }
        bytes += size;
        count -= size;
    }
    close(descriptor);
}
inline std::string WorkbenchToken() {
    unsigned char bytes[16];
    size_t filled = 0;
#ifdef SYS_getrandom
    while (filled < sizeof(bytes)) {
        // The glibc wrapper was introduced in 2.25. The Linux syscall works with 2.17.
        const auto count = syscall(SYS_getrandom, bytes + filled, sizeof(bytes) - filled, 0U);
        if (count < 0 && errno == EINTR)
            continue;
        if (count < 0 && errno == ENOSYS)
            break;
        if (count <= 0)
            throw WorkbenchRandomFailure(count < 0 ? errno : EIO);
        filled += count;
    }
#endif
    if (filled < sizeof(bytes))
        ReadWorkbenchRandomDevice(bytes + filled, sizeof(bytes) - filled);
    const char digits[] = "0123456789abcdef";
    std::string value;
    for (auto b : bytes) {
        value += digits[b >> 4];
        value += digits[b & 15];
    }
    return value;
}
inline Json WorkbenchFailure(const std::exception &e) {
    auto known = dynamic_cast<const WorkbenchError *>(&e);
    auto io = dynamic_cast<const fs::filesystem_error *>(&e);
    std::string code = known                                                      ? known->m_code
                       : io && io->code() == std::errc::no_such_file_or_directory ? "ENOENT"
                                                                                  : "COMMAND_FAILED";
    if (io && io->code() == std::errc::permission_denied)
        code = "EACCES";
    Json error = {{"code", code}, {"message", e.what()}};
    if (known && known->m_files.is_array())
        error["files"] = known->m_files;
    if (known && known->m_inputDiagnostic.is_object())
        error["inputDiagnostic"] = known->m_inputDiagnostic;
    return {{"version", 1}, {"status", "failed"}, {"error", std::move(error)}};
}
inline WorkbenchError ExportFailure(const char *operation, int errorNumber) {
    const char *code = "WRITE_FAILED";
    switch (errorNumber) {
    case EEXIST:
        code = "EEXIST";
        break;
    case EFBIG:
        code = "EFBIG";
        break;
    case ENOSPC:
        code = "ENOSPC";
        break;
    case EDQUOT:
        code = "EDQUOT";
        break;
    case EROFS:
        code = "EROFS";
        break;
    case EACCES:
        code = "EACCES";
        break;
    case EPERM:
        code = "EPERM";
        break;
    case EIO:
        code = "EIO";
        break;
    }
    return WorkbenchError(code, std::string(operation) + ": " +
                                    std::error_code(errorNumber, std::generic_category()).message());
}
// A session entry retains neither a descriptor nor input bytes. Both the
// selected name and its resolved target must still identify the same file.
struct WorkbenchFileSnapshot {
    fs::path m_path, m_canonical;
    struct stat m_identity;
};
// The descriptor pins the checked file; each response owns only one bounded chunk.
class WorkbenchInput {
    int descriptor_;
    struct stat identity_;
    size_t chunkBytes_;
    std::string name_;
    fs::path path_, canonical_;
    std::string inlineText_;
    void VerifyIdentity(const struct stat &info) const {
        if (info.st_dev != identity_.st_dev || info.st_ino != identity_.st_ino ||
            info.st_size != identity_.st_size || info.st_mtim.tv_sec != identity_.st_mtim.tv_sec ||
            info.st_mtim.tv_nsec != identity_.st_mtim.tv_nsec || info.st_ctim.tv_sec != identity_.st_ctim.tv_sec ||
            info.st_ctim.tv_nsec != identity_.st_ctim.tv_nsec)
            throw WorkbenchError("FILE_CHANGED", "Input changed while reading");
    }
    void Verify() const {
        struct stat info;
        if (fstat(descriptor_, &info))
            throw WorkbenchError("READ_FAILED", "Cannot inspect input: " +
                                    std::error_code(errno, std::generic_category()).message());
        VerifyIdentity(info);
    }
    static std::string Encode(const std::string &bytes) {
        static const char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        std::string encoded;
        encoded.reserve((bytes.size() + 2) / 3 * 4);
        for (size_t i = 0; i < bytes.size(); i += 3) {
            const auto first = static_cast<unsigned char>(bytes[i]);
            const auto second = i + 1 < bytes.size() ? static_cast<unsigned char>(bytes[i + 1]) : 0;
            const auto third = i + 2 < bytes.size() ? static_cast<unsigned char>(bytes[i + 2]) : 0;
            encoded.push_back(alphabet[first >> 2]);
            encoded.push_back(alphabet[((first & 3) << 4) | (second >> 4)]);
            encoded.push_back(i + 1 < bytes.size() ? alphabet[((second & 15) << 2) | (third >> 6)] : '=');
            encoded.push_back(i + 2 < bytes.size() ? alphabet[third & 63] : '=');
        }
        return encoded;
    }

  public:
    WorkbenchInput(int descriptor, const struct stat &identity, size_t chunkBytes, const fs::path &path, fs::path canonical)
        : descriptor_(descriptor), identity_(identity), chunkBytes_(chunkBytes), name_(path.filename().string()),
          path_(path), canonical_(std::move(canonical)) {}
    WorkbenchInput(std::string name, std::string text, size_t chunkBytes)
        : descriptor_(-1), identity_{}, chunkBytes_(chunkBytes), name_(std::move(name)), inlineText_(std::move(text)) {
        identity_.st_size = static_cast<off_t>(inlineText_.size());
    }
    ~WorkbenchInput() { if (descriptor_ >= 0) close(descriptor_); }
    WorkbenchInput(const WorkbenchInput &) = delete;
    WorkbenchInput &operator=(const WorkbenchInput &) = delete;
    uint64_t Size() const { return static_cast<uint64_t>(identity_.st_size); }
    size_t ChunkBytes() const { return chunkBytes_; }
    const std::string &Name() const { return name_; }
    WorkbenchFileSnapshot Snapshot() const {
        if (descriptor_ < 0) throw WorkbenchError("ACCESS_DENIED", "Inline input cannot be reopened");
        return {path_, canonical_, identity_};
    }
    void VerifySnapshot(const WorkbenchFileSnapshot &saved) const {
        if (canonical_ != saved.m_canonical) throw WorkbenchError("FILE_CHANGED", "Input target changed");
        VerifyIdentity(saved.m_identity);
        VerifyUnchanged();
    }
    void VerifyUnchanged() const {
        if (descriptor_ < 0) return;
        std::error_code error;
        struct stat current;
        if (fs::canonical(path_, error) != canonical_ || error || stat(canonical_.c_str(), &current))
            throw WorkbenchError("FILE_CHANGED", "Input changed before publishing the result");
        VerifyIdentity(current);
    }
    std::string ReadBytes(uint64_t offset) const {
        if (offset > Size()) throw WorkbenchError("INVALID_ARGUMENT", "Expected a valid input offset");
        if (descriptor_ < 0) return inlineText_.substr(offset, chunkBytes_);
        Verify();
        std::string bytes(static_cast<size_t>(std::min<uint64_t>(chunkBytes_, Size() - offset)), '\0');
        size_t used = 0;
        while (used < bytes.size()) {
            const auto count = pread(descriptor_, bytes.data() + used, bytes.size() - used,
                                     static_cast<off_t>(offset + used));
            if (count < 0 && errno == EINTR) continue;
            if (count < 0)
                throw WorkbenchError("READ_FAILED", "Cannot read input: " +
                                        std::error_code(errno, std::generic_category()).message());
            if (!count) throw WorkbenchError("FILE_CHANGED", "Input changed while reading");
            used += static_cast<size_t>(count);
        }
        Verify();
        return bytes;
    }
    Json ReadChunk(uint64_t offset) const {
        const auto bytes = ReadBytes(offset);
        return {{"offset", offset}, {"data", Encode(bytes)}, {"eof", offset + bytes.size() == Size()}};
    }
};
class WorkbenchFiles {
    std::vector<fs::path> roots_;
    fs::path state_, privateDir_, logDir_, defaultPath_;
    bool Protected(const fs::path &path) const {
        return path == state_ || path == state_.string() + ".lock" ||
               path == state_.string() + ".tmp." + std::to_string(getpid()) || Within(path, privateDir_) ||
               (!logDir_.empty() && Within(path, logDir_));
    }
    static bool Within(const fs::path &path, const fs::path &root) {
        auto rel = path.lexically_relative(root);
        return !rel.empty() && *rel.begin() != "..";
    }
    fs::path Check(const fs::path &input, bool browser) const {
        auto path = fs::canonical(input);
        if (Protected(path) || (browser && std::none_of(roots_.begin(), roots_.end(), [&](const auto &root) {
                                    return Within(path, root);
                                })))
            throw WorkbenchError("ACCESS_DENIED", "Path is outside the available files");
        return path;
    }
    static struct stat InspectInput(int fd) {
        struct stat info;
        if (fstat(fd, &info))
            throw WorkbenchError("READ_FAILED", "Cannot inspect input: " +
                                    std::error_code(errno, std::generic_category()).message());
        return info;
    }

  public:
    WorkbenchFiles(std::vector<std::string> roots, fs::path state, fs::path dir, fs::path logs)
        : state_(fs::weakly_canonical(std::move(state))), privateDir_(fs::canonical(std::move(dir))),
          logDir_(std::move(logs)) {
        const bool defaultRoots = roots.empty();
        if (defaultRoots) {
            defaultPath_ = fs::canonical(fs::current_path());
            roots.push_back(defaultPath_.root_path());
        }
        for (const auto &root : roots) {
            auto path = fs::canonical(root);
            if (!fs::is_directory(path))
                throw WorkbenchError("NOT_DIRECTORY", "Invalid browse root");
            roots_.push_back(path);
        }
        if (!defaultRoots)
            defaultPath_ = roots_[0];
    }
    const fs::path &DefaultPath() const {
        return defaultPath_;
    }
    Json Roots() const {
        Json result = Json::array();
        for (const auto &root : roots_)
            result.push_back(root.string());
        return result;
    }
    std::shared_ptr<WorkbenchInput> OpenInput(const fs::path &path, bool browser, uint64_t maximum,
                                             size_t chunkBytes) const {
        const auto canonical = Check(path, browser);
        const int descriptor = open(canonical.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW);
        if (descriptor < 0)
            throw WorkbenchError(errno == EACCES ? "EACCES" : "READ_FAILED",
                                 "Cannot open " + path.filename().string());
        try {
            Check("/proc/self/fd/" + std::to_string(descriptor), browser);
            const auto identity = InspectInput(descriptor);
            if (!S_ISREG(identity.st_mode) || identity.st_size < 0 ||
                static_cast<uint64_t>(identity.st_size) > maximum)
                throw WorkbenchError("FILE_LIMIT", "Expected a regular file within the input transfer limit");
            return std::make_shared<WorkbenchInput>(descriptor, identity, chunkBytes, path, canonical);
        } catch (...) {
            close(descriptor);
            throw;
        }
    }
    std::shared_ptr<WorkbenchInput> ReopenNetlist(const WorkbenchFileSnapshot &saved, size_t chunkBytes) const {
        try {
            // An original CLI command may have used a path outside the
            // browser roots. A resume token does not grant CLI privileges.
            auto input = OpenInput(saved.m_path, true, ordinaryInputBytes, chunkBytes);
            input->VerifySnapshot(saved);
            return input;
        } catch (const fs::filesystem_error &error) {
            if (error.code() == std::errc::permission_denied)
                throw WorkbenchError("ACCESS_DENIED", "Server input is no longer accessible");
            throw WorkbenchError("FILE_CHANGED", "Original server input is unavailable");
        } catch (const WorkbenchError &error) {
            if (error.m_code == "FILE_LIMIT") throw WorkbenchError("FILE_CHANGED", "Server input changed");
            throw;
        }
    }
    Json Read(const fs::path &path, bool browser) const {
        auto canonical = Check(path, browser);
        int fd = open(canonical.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW);
        if (fd < 0)
            throw WorkbenchError(errno == EACCES ? "EACCES" : "READ_FAILED",
                                 "Cannot open " + path.filename().string());
        try {
            Check("/proc/self/fd/" + std::to_string(fd), browser);
            const auto before = InspectInput(fd);
            if (!S_ISREG(before.st_mode) || before.st_size > ordinaryInputBytes)
                throw WorkbenchError("FILE_LIMIT", "Expected a regular file under 16 MiB");
            std::string text;
            std::array<char, 65536> buf;
            for (;;) {
                auto n = read(fd, buf.data(), buf.size());
                if (n == 0)
                    break;
                if (n < 0 && errno == EINTR)
                    continue;
                if (n < 0)
                    throw WorkbenchError("READ_FAILED", "Cannot read input");
                if (text.size() + n > static_cast<size_t>(before.st_size))
                    throw WorkbenchError("FILE_CHANGED", "Input changed");
                text.append(buf.data(), n);
            }
            const auto after = InspectInput(fd);
            if (text.size() != static_cast<size_t>(before.st_size) || after.st_size != before.st_size ||
                after.st_mtim.tv_sec != before.st_mtim.tv_sec || after.st_mtim.tv_nsec != before.st_mtim.tv_nsec ||
                after.st_ctim.tv_sec != before.st_ctim.tv_sec || after.st_ctim.tv_nsec != before.st_ctim.tv_nsec)
                throw WorkbenchError("FILE_CHANGED", "Input changed");
            Json result = {{"name", path.filename().string()}, {"text", std::move(text)}};
            close(fd);
            return result;
        } catch (...) {
            close(fd);
            throw;
        }
    }
    Json List(fs::path path, std::string filter, int number, bool browser = true, bool prefix = false) const {
        path = Check(path.empty() ? defaultPath_ : path, browser);
        if (number < 1)
            throw WorkbenchError("INVALID_ARGUMENT", "Invalid page number");
        std::vector<std::pair<bool, std::string>> entries;
        auto lower = [](std::string s) {
            for (char &c : s)
                if (c >= 'A' && c <= 'Z')
                    c += 'a' - 'A';
            return s;
        };
        if (!prefix)
            filter = lower(filter);
        // Enumerate the same opened directory that passed the second root check.
        // Holding the descriptor also pins it if an ancestor changes during enumeration.
        struct OpenDirectory {
            int m_fd;
            ~OpenDirectory() {
                if (m_fd >= 0)
                    close(m_fd);
            }
        };
        const OpenDirectory directory{open(path.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)};
        if (directory.m_fd < 0)
            throw fs::filesystem_error("Cannot open directory", path,
                                       std::error_code(errno, std::generic_category()));
        const fs::path descriptorPath = "/proc/self/fd/" + std::to_string(directory.m_fd);
        path = Check(descriptorPath, browser);
        for (const auto &e : fs::directory_iterator(descriptorPath)) {
            auto type = e.symlink_status().type();
            auto name = e.path().filename().string();
            if ((type != fs::file_type::directory && type != fs::file_type::regular) ||
                Protected(path / name))
                continue;
            if (prefix ? name.compare(0, filter.size(), filter) != 0
                       : lower(name).find(filter) == std::string::npos)
                continue;
            entries.emplace_back(type != fs::file_type::directory, name);
            if (entries.size() > 50000)
                throw WorkbenchError("DIRECTORY_LIMIT", "Narrow the directory filter");
        }
        std::sort(entries.begin(), entries.end());
        Json page = Json::array();
        for (size_t i = (size_t(number) - 1) * 100; i < entries.size() && page.size() < 100; i++)
            page.push_back({{"name", entries[i].second}, {"directory", !entries[i].first}});
        return {{"path", path.string()},
                {"roots", Roots()},
                {"entries", page},
                {"number", number},
                {"total", entries.size()}};
    }
    Json Output(fs::path path, const std::string &text, bool overwrite) const {
        path = fs::canonical(path.parent_path()) / path.filename();
        if (Protected(path))
            throw WorkbenchError("ACCESS_DENIED", "Protected output");
        const auto tmp = path.parent_path() / (".ngb-export-" + WorkbenchToken());
        int fd = open(tmp.c_str(), O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
        if (fd < 0)
            throw ExportFailure("Cannot prepare export", errno);
        try {
            size_t pos = 0;
            while (pos < text.size()) {
                auto n = write(fd, text.data() + pos, text.size() - pos);
                if (n < 0 && errno == EINTR)
                    continue;
                if (n <= 0)
                    throw ExportFailure("Cannot complete export", n == 0 ? EIO : errno);
                pos += n;
            }
            if (fsync(fd))
                throw ExportFailure("Cannot sync export", errno);
            const int closeResult = close(fd);
            fd = -1;
            if (closeResult < 0)
                throw ExportFailure("Cannot finish export", errno);
            if (overwrite ? rename(tmp.c_str(), path.c_str()) : link(tmp.c_str(), path.c_str()))
                throw ExportFailure("Cannot install export", errno);
            unlink(tmp.c_str());
            return {{"path", path.string()}, {"bytes", text.size()}};
        } catch (...) {
            if (fd >= 0)
                close(fd);
            unlink(tmp.c_str());
            throw;
        }
    }
};
} // namespace ngb
