#include "WorkbenchTransport.h"
#include <atomic>
#include <cstdarg>
#include <future>
#include <iostream>

using ngb::Json;
namespace fs = std::filesystem;
namespace {
std::string catalogue;
std::atomic<long long> now{1000};
class Gate {
    std::mutex mutex_;
    std::condition_variable changed_;
    bool open_ = true, entered_ = false;
  public:
    void Arm() {
        std::lock_guard<std::mutex> lock(mutex_);
        open_ = entered_ = false;
    }
    void Enter() {
        std::unique_lock<std::mutex> lock(mutex_);
        if (open_) return;
        entered_ = true;
        changed_.notify_all();
        if (!changed_.wait_for(lock, std::chrono::seconds(4), [&] { return open_; }))
            throw std::runtime_error("I/O gate was not released by its caller");
    }
    void WaitForEntry() {
        std::unique_lock<std::mutex> lock(mutex_);
        if (!changed_.wait_for(lock, std::chrono::seconds(4), [&] { return entered_; }))
            throw std::runtime_error("I/O did not reach the expected gate");
    }
    void Release() {
        std::lock_guard<std::mutex> lock(mutex_);
        open_ = true;
        changed_.notify_all();
    }
};
Gate reading, writing, listing, chunks;
std::atomic<bool> failSync{false};
void Require(bool check, const char *message) {
    if (!check) throw std::runtime_error(message);
}
class Fixture {
  public:
    fs::path m_root;
    Fixture() {
        char path[] = "workbench-jobs-XXXXXX";
        if (!mkdtemp(path)) throw std::runtime_error("Cannot create test directory");
        m_root = fs::absolute(path);
        fs::create_directory(m_root / "private");
        setenv("NGB_LOG_DIR", (m_root / "logs").c_str(), 1);
        std::ofstream(m_root / "top.v") << "module top; endmodule\n";
    }
    ~Fixture() {
        std::error_code ignored;
        fs::remove_all(m_root, ignored);
    }
};
void VerifyBrowsePaths(const fs::path &root) {
    const auto workspace = root / "workspace", sibling = root / "data";
    fs::create_directory(workspace);
    fs::create_directory(sibling);
    std::ofstream(sibling / "outside.v") << "module outside; endmodule\n";
    std::ofstream(root / "state") << "protected state\n";
    fs::create_directory_symlink(sibling, workspace / "linked");
    struct RestoreDirectory {
        fs::path m_path = fs::current_path();
        ~RestoreDirectory() { fs::current_path(m_path); }
    } restore;
    fs::current_path(workspace);
    ngb::WorkbenchFiles files({}, root / "state", root / "private", root / "logs");
    Require(files.Roots() == Json::array({"/"}), "Default roots must permit the user-accessible filesystem");
    Require(files.DefaultPath() == workspace, "Default browser directory must stay at the launch directory");
    Require(files.List({}, "", 1).at("path") == workspace.string(), "Empty picker path must start at launch cwd");
    Require(files.List(sibling, "", 1).at("entries").at(0).at("name") == "outside.v",
            "Default browsing must allow sibling directories");
    Require(files.Read(sibling / "outside.v", true).at("text") == "module outside; endmodule\n",
            "Default browsing must read accessible files outside launch cwd");
    Require(files.List(workspace / "linked", "", 1).at("path") == sibling.string(),
            "Default browsing must resolve accessible symlink targets");
    const auto denied = [](const auto &action) {
        try { action(); }
        catch (const ngb::WorkbenchError &error) {
            Require(ngb::WorkbenchFailure(error).at("error").at("code") == "ACCESS_DENIED",
                    "Protected paths must keep their structured diagnostic");
            return;
        }
        throw std::runtime_error("Protected or restricted path was accepted");
    };
    denied([&] { files.Read(root / "state", true); });
    denied([&] { files.List(root / "private", "", 1); });
    ngb::WorkbenchFiles restricted({workspace.string()}, root / "state", root / "private", root / "logs");
    Require(restricted.Roots() == Json::array({workspace.string()}), "Explicit browse roots must remain restricted");
    Require(restricted.DefaultPath() == workspace, "Explicit roots must retain their initial directory");
    denied([&] { restricted.List(sibling, "", 1); });
    denied([&] { restricted.List(workspace / "linked", "", 1); });
    if (geteuid() != 0) {
        const auto unreadable = root / "unreadable";
        fs::create_directory(unreadable);
        fs::permissions(unreadable, fs::perms::none);
        Json failure;
        try { files.List(unreadable, "", 1); }
        catch (const fs::filesystem_error &error) { failure = ngb::WorkbenchFailure(error); }
        fs::permissions(unreadable, fs::perms::owner_all);
        Require(failure.at("error").at("code") == "EACCES", "Default browsing must preserve OS permission failures");
    }
}
}

namespace ngb {
const EmbeddedAsset *findEmbeddedAsset(const std::string &route) {
    static const EmbeddedAsset asset{"src/contracts/workbench_commands.json",
        reinterpret_cast<const unsigned char *>(catalogue.data()), catalogue.size()};
    return route == asset.route ? &asset : nullptr;
}
}
// Pause actual directory listing, regular-file read and atomic export at their OS boundaries.
extern "C" int __real_open(const char *, int, ...);
extern "C" int __wrap_open(const char *path, int flags, ...) {
    if (flags & O_DIRECTORY) listing.Enter();
    bool takesMode = (flags & O_CREAT) != 0;
#ifdef O_TMPFILE
    takesMode = takesMode || (flags & O_TMPFILE) == O_TMPFILE;
#endif
    if (takesMode) {
        va_list args;
        va_start(args, flags);
        const auto mode = va_arg(args, mode_t);
        va_end(args);
        return __real_open(path, flags, mode);
    }
    return __real_open(path, flags);
}
extern "C" ssize_t __real_read(int, void *, size_t);
extern "C" ssize_t __wrap_read(int fd, void *buffer, size_t count) {
    const auto bytes = __real_read(fd, buffer, count);
    reading.Enter();
    return bytes;
}
extern "C" ssize_t __real_pread(int, void *, size_t, off_t);
extern "C" ssize_t __wrap_pread(int fd, void *buffer, size_t count, off_t offset) {
    const auto bytes = __real_pread(fd, buffer, count, offset);
    chunks.Enter();
    return bytes;
}
extern "C" int __real_fsync(int);
extern "C" int __wrap_fsync(int fd) {
    writing.Enter();
    if (failSync) { errno = EIO; return -1; }
    return __real_fsync(fd);
}

int main(int argc, char **argv) {
    try {
        Require(argc == 2, "Provide the workbench catalogue");
        std::ifstream input(argv[1]);
        catalogue.assign(std::istreambuf_iterator<char>(input), {});
        Fixture fixture;
        auto &root = fixture.m_root;
        VerifyBrowsePaths(root);
        const auto parseHeader = [](const std::string &fields, const std::string &body) {
            return ngb::ReadWorkbenchRequest(-1, "POST / HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost\r\n" +
                fields + "\r\n" + body, false);
        };
        Require(parseHeader("Content-Type: application/json; charset=utf-8\r\nContent-Length: 2\r\n", "{}unused").empty(),
                "JSON must stop at the declared byte length");
        for (const std::string fields : {"Content-Type: text/plain\r\nContent-Length: 2\r\n",
                 "Content-Type: application/json\r\nContent-Length: 2x\r\n",
                 "Content-Type: application/json\r\nTransfer-Encoding: unknown\r\n"}) {
            try { parseHeader(fields, "{}"); throw std::runtime_error("invalid test header accepted"); }
            catch (const ngb::WorkbenchError &) {}
        }
        auto broker = std::make_shared<ngb::WorkbenchBroker>(
            ngb::WorkbenchFiles({root.string()}, root / "state", root / "private", root / "logs"),
            (root / "state").string(), "test", +[] { return now.load(); });
        {
            auto bounded = std::make_shared<ngb::WorkbenchBroker>(
                ngb::WorkbenchFiles({root.string()}, root / "state", root / "private", root / "logs"),
                (root / "state").string(),"provider-capacity",+[] { return now.load(); },8);
            std::vector<std::future<bool>> polls;
            for (int index = 0; index < 8; ++index) {
                auto identity = bounded->Handle({{"op","join"},{"version",1},{"token",bounded->m_pair}},false);
                polls.push_back(std::async(std::launch::async,[bounded,identity] {
                    auto request = identity;
                    request.update(Json{{"op","poll"},{"version",1},{"lane","work"},{"waitMs",5000}});
                    try { bounded->Handle(request,false); }
                    catch (const ngb::InterruptedWorkbenchPoll &error) { return error.m_code == "PAGE_UNAVAILABLE"; }
                    return false;
                }));
            }
            const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(1);
            while (bounded->WaitingPollCount() != 8 && std::chrono::steady_clock::now() < deadline) std::this_thread::yield();
            Require(bounded->WaitingPollCount() == 8,"Provider idle poll quota did not admit its eight reserved waiters");
            auto ninth = bounded->Handle({{"op","join"},{"version",1},{"token",bounded->m_pair}},false);
            ninth.update(Json{{"op","poll"},{"version",1},{"lane","work"},{"waitMs",5000}});
            const auto before = std::chrono::steady_clock::now();
            Require(!bounded->Handle(ninth,false).contains("job") &&
                std::chrono::steady_clock::now() - before < std::chrono::milliseconds(200),
                "A ninth idle poll must return immediately and preserve control worker capacity");
            bounded->BeginShutdown();
            for (auto &poll : polls) Require(poll.get(),"Shutdown must cancel every capacity-limited idle poll");
            Require(!bounded->WaitingPollCount(),"Cancelled capacity-limited polls leaked their quota");
        }
        {
            auto stream = broker->Events().Open({"page","job"});
            broker->Handle({{"op","join"},{"version",1},{"token",broker->m_pair}}, false);
            now += 45000;
            broker->ExpireInactive();
            broker->ExpireInactive();
            const auto pages = broker->Events().Read(stream, 0);
            Require(pages.size() == 2 && pages.at(0).at("type") == "page.connected" &&
                    pages.at(1).at("type") == "page.disconnected",
                    "Idle page must emit one disconnect without a new broker request");
            broker->Handle({{"op","command"},{"version",1},{"id","unclaimed"},
                            {"argv",{"--deferred","module","open","top"}}}, true);
            now += 120000;
            broker->ExpireInactive();
            const auto jobs = broker->Events().Read(stream, 0);
            Require(jobs.size() == 2 && jobs.at(0).at("type") == "job.accepted" &&
                    jobs.at(1).at("type") == "job.failed" && jobs.at(1).at("error").at("code") == "STALE_DOCUMENT",
                    "Unclaimed navigation must expire without a new broker request");
            broker->Events().Release(stream);
        }
        auto join = [&] { return broker->Handle({{"op","join"},{"version",1},{"token",broker->m_pair}}, false); };
        auto a = join(), b = join();
        auto page = [&](const Json &identity, const std::string &op, Json fields = Json::object()) {
            fields.update(identity);
            fields.update(Json{{"op",op},{"version",1}});
            return broker->Handle(fields, false);
        };
        auto stale = join();
        page(stale,"leave");
        try {
            page(stale,"poll");
            throw std::runtime_error("A stale poll was accepted");
        } catch (const ngb::InterruptedWorkbenchPoll &) {
            throw std::runtime_error("A stale poll was misclassified as an interrupted waiter");
        } catch (const ngb::WorkbenchError &error) {
            Require(error.m_code == "PAGE_UNAVAILABLE","Wrong stale poll diagnostic");
        }
        // A subscriber may arrive between browser polls. Remember notifications
        // per lane so the next long poll immediately advertises the change.
        for (const auto &lane : {"work","cancel"}) page(a,"poll",{{"lane",lane}});
        auto selectionStream = broker->Events().Open({"selection"});
        for (const auto &lane : {"work","cancel"}) {
            const auto before = std::chrono::steady_clock::now();
            const auto response = page(a,"poll",{{"lane",lane},{"waitMs",5000}});
            Require(response.at("eventsSubscribed") && std::chrono::steady_clock::now() - before < std::chrono::milliseconds(200),
                "Subscription in the gap between polls must be advertised immediately in each lane");
        }
        broker->Events().Release(selectionStream);
        for (const auto &lane : {"work","cancel"}) {
            const auto before = std::chrono::steady_clock::now();
            const auto response = page(a,"poll",{{"lane",lane},{"waitMs",5000}});
            Require(!response.at("eventsSubscribed") && std::chrono::steady_clock::now() - before < std::chrono::milliseconds(200),
                "Unsubscribe between polls must be advertised immediately in each lane");
        }
        auto pendingEvents = std::async(std::launch::async,[&] { return page(a,"poll",{{"lane","work"},{"waitMs",5000}}); });
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
        selectionStream = broker->Events().Open({"selection"});
        Require(pendingEvents.wait_for(std::chrono::milliseconds(200)) == std::future_status::ready &&
            pendingEvents.get().at("eventsSubscribed"), "Opening an event stream must wake an existing poll");
        broker->Events().Release(selectionStream);
        auto cmd = [&](const Json &args, const std::string &id, const Json &target) {
            return broker->Handle({{"op","command"},{"version",1},{"id",id},{"argv",args},
                                   {"page",target.at("page")},{"cwd",root.string()}}, true);
        };
        // A cancelled or disconnected stream must not block other page activity
        // or publish bytes/errors after its owning connection has gone away.
        const auto libraryPath = root / "stream.lib";
        std::ofstream(libraryPath) << "library(test) {}";
        const auto streamPage = join();
        cmd({"liberty","load",libraryPath.string()}, "stream-read", streamPage);
        page(streamPage,"poll");
        const auto source = page(streamPage,"inputs",{{"id","stream-read"}}).at("files").at(0).at("source");
        page(streamPage,"grant",{{"id","stream-read"}});
        chunks.Arm();
        auto streaming = std::async(std::launch::async, [&] {
            try {
                page(streamPage,"input-chunk",{{"id","stream-read"},{"inputId",source.at("id")},{"offset",0}});
                return std::string("completed");
            } catch (const ngb::WorkbenchError &error) { return error.m_code; }
        });
        chunks.WaitForEntry();
        auto disconnecting = std::async(std::launch::async, [&] {
            page(streamPage,"leave");
            return page(b,"pulse");
        });
        const auto streamReady = disconnecting.wait_for(std::chrono::seconds(1));
        Require(broker->HasPendingFileWork(), "In-flight chunks must remain owned until I/O completes");
        chunks.Release();
        disconnecting.get();
        Require(streamReady == std::future_status::ready, "Chunk I/O blocked a disconnect or another page");
        Require(streaming.get() == "CANCELLED", "A disconnected chunk must not publish bytes or stale errors");
        Require(!broker->HasPendingFileWork(), "Completed chunk I/O must release its outstanding work");
        const auto changing = root / "changing.v";
        // A picker may disconnect while the I/O lock is released between two handles.
        const auto picker = join();
        const auto listed = page(picker, "list", {{"path",root.string()},{"filter","top.v"}});
        const auto handle = listed.at("entries").at(0).at("handle");
        cmd({"files","submit"}, "picker-read", picker);
        page(picker,"poll");
        page(picker,"grant",{{"id","picker-read"}});
        try {
            page(picker, "picker-files", {{"id","picker-read"},{"argv", {"design","add",handle,"--page",b.at("page")}}});
            throw std::runtime_error("cross-page picker read accepted");
        } catch (const ngb::WorkbenchError &error) {
            Require(error.m_code == "ACCESS_DENIED", "unexpected picker page diagnostic");
        }
        reading.Arm();
        auto batch = std::async(std::launch::async, [&] {
            try {
                page(picker, "picker-files", {{"id","picker-read"},{"argv", {"design","add",handle,handle}}});
                return std::string("completed");
            } catch (const ngb::WorkbenchError &error) { return error.m_code; }
        });
        reading.WaitForEntry();
        page(picker, "leave");
        reading.Release();
        Require(batch.get() == "CANCELLED", "disconnected picker read must not return files or a stale handle error");
        try {
            page(a, "import", {{"argv", {"design","open","top.v","--page",b.at("page")}}});
            throw std::runtime_error("cross-page import accepted");
        } catch (const ngb::WorkbenchError &error) {
            Require(error.m_code == "ACCESS_DENIED", "unexpected cross-page diagnostic");
        }
        for (bool fromPage : {false, true}) {
            const auto owner = join();
            listing.Arm();
            auto scan = std::async(std::launch::async, [&] {
                try {
                    if (fromPage) page(owner, "list", {{"path",root.string()}});
                    else cmd({"fs","ls",root.string()}, "slow-ls", owner);
                    return std::string("completed");
                } catch (const ngb::WorkbenchError &error) { return error.m_code; }
            });
            listing.WaitForEntry();
            auto disconnect = std::async(std::launch::async, [&] {
                page(owner, "leave");
                return page(b,"pulse");
            });
            const auto ready = disconnect.wait_for(std::chrono::seconds(1));
            listing.Release();
            disconnect.get();
            Require(ready == std::future_status::ready, "Slow directory scan blocked another page or disconnect");
            Require(scan.get() == (fromPage ? "PAGE_UNAVAILABLE" : "completed"),
                    "Directory handles must belong to the connection that requested them");
        }
        const std::string original(128 * 1024, 'a');
        for (const std::string id : {"truncate", "rewrite"}) {
            std::ofstream(changing) << original;
            fs::last_write_time(changing, fs::last_write_time(changing) - std::chrono::hours(2));
            reading.Arm();
            auto importing = std::async(std::launch::async, [&] {
                return cmd({"design","open","changing.v"}, id, a);
            });
            reading.WaitForEntry();
            std::ofstream(changing) << std::string(id == "truncate" ? 20 : original.size(), 'b');
            reading.Release();
            auto result = importing.get();
            Require(result.at("error").at("code") == "FILE_CHANGED" && result.at("status") == "failed",
                    "concurrent regeneration must reject an incomplete or mixed source");
            Require(!page(a, "poll").contains("job"), "changed source must not reach the page");
        }
        reading.Arm();
        auto launched = cmd({"design","open","top.v","--async"}, "slow-read", a);
        Require(launched.at("status") == "reading", "async must return a receipt ahead of the file read");
        reading.WaitForEntry();
        auto cancelled = cmd({"job","cancel","slow-read"}, "cancel", a);
        Require(cancelled.at("status") == "cancelled", "file reads must be cancellable");
        reading.Release();

        const auto target = (root / "result.svg").string();
        cmd({"svg","export","--out",target}, "export", a);
        Require(page(a,"poll").at("job").at("id") == "export", "cancelled read cannot be delivered");
        Require(page(a,"grant",{{"id","export"}}).at("granted"), "export grant");
        writing.Arm();
        auto ack = [&] {
            return page(a,"ack",{{"id","export"},{"context",{{"documentVersion",17}}},
                                 {"result",{{"text","<svg/>"}}}});
        };
        auto first = std::async(std::launch::async, ack);
        writing.WaitForEntry();
        auto second = std::async(std::launch::async, ack);
        Require(page(a,"status",{{"id","export"}}).at("status") == "writing", "writing visible in status");
        Require(cmd({"module","list"}, "sibling", b).at("status") == "queued", "sibling page can enqueue");
        Require(page(b,"poll").at("job").at("id") == "sibling", "sibling page can receive work");
        try {
            cmd({"job","cancel","export"}, "cancel", a);
            throw std::runtime_error("export must not cancel after write starts");
        } catch (const ngb::WorkbenchError &error) {
            Require(error.m_code == "ALREADY_EXECUTING", "wrong cancellation diagnostic");
        }
        writing.Release();
        auto receipt = first.get();
        Require(receipt.at("status") == "committed" && receipt.at("documentVersion") == 17 &&
                second.get() == receipt && fs::file_size(target) == 6, "duplicate ack must commit exactly once");

        cmd({"svg","export","--out",target,"--overwrite"}, "bad-write", a);
        page(a,"poll");
        page(a,"grant",{{"id","bad-write"}});
        failSync = true;
        auto failed = page(a,"ack",{{"id","bad-write"},{"result",{{"text","discarded"}}}});
        failSync = false;
        Require(failed.at("error").at("code") == "EIO" && fs::file_size(target) == 6,
                "failure must retain existing export");
        size_t logged = 0;
        std::set<std::string> readFailures;
        for (const auto &entry : fs::directory_iterator(root / "logs")) {
            if (entry.path().filename().string().find(".error.jsonl") == std::string::npos) continue;
            std::ifstream log(entry.path());
            for (std::string line; std::getline(log,line);) {
                auto details = Json::parse(line).at("details");
                const auto id = details.value("requestId", "");
                if (id == "truncate" || id == "rewrite")
                    Require(details.at("operation") == "design open" && details.at("page") == a.at("page") &&
                            details.at("error").at("code") == "FILE_CHANGED" && readFailures.insert(id).second,
                            "each changed input must log one scoped original error");
                if (details.value("requestId","") != "bad-write") continue;
                Require(details.at("operation") == "svg export" && details.at("page") == a.at("page") &&
                        details.at("error").at("code") == "EIO", "export failure log lost its scope");
                ++logged;
            }
        }
        Require(logged == 1 && readFailures.size() == 2, "one owning diagnostic per read or export failure");
        for (int i = 0; i < 16; ++i) {
            now += 40000;
            page(a,"pulse");
        }
        try {
            page(a,"status",{{"id","export"}});
            throw std::runtime_error("browser-only use must expire old receipts");
        } catch (const ngb::WorkbenchError &error) {
            Require(error.m_code == "REQUEST_EXPIRED", "wrong expiry diagnostic");
        }

        cmd({"svg","export","--out",target,"--overwrite"}, "final-export", a);
        page(a,"poll");
        page(a,"grant",{{"id","final-export"}});
        writing.Arm();
        auto acknowledged = std::async(std::launch::async, [&] {
            return page(a,"ack",{{"id","final-export"},{"context",{{"documentVersion",21}}},
                                 {"result",{{"text","<svg>done</svg>"}}}});
        });
        writing.WaitForEntry();
        reading.Arm();
        cmd({"design","open","top.v","--async"}, "last-read", a);
        reading.WaitForEntry();
        broker->BeginShutdown();
        Require(broker->HasPendingFileWork(), "shutdown must drain active I/O");
        Require(broker->Handle({{"op","identity"},{"version",1}}, true).at("pid") == getpid(),
                "shutdown must preserve process identity");
        try {
            join();
            throw std::runtime_error("shutdown must not accept new work");
        } catch (const ngb::WorkbenchError &error) {
            Require(error.m_code == "SERVER_STOPPING", "wrong shutdown diagnostic");
        }
        writing.Release();
        auto finalReceipt = acknowledged.get();
        Require(finalReceipt.at("status") == "committed" && finalReceipt.at("documentVersion") == 21 &&
                fs::file_size(target) == 15, "shutdown must finish an acknowledged export");
        Require(broker->HasPendingFileWork(), "cancelled reader still owns its I/O");
        reading.Release();
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(3);
        while (broker->HasPendingFileWork() && std::chrono::steady_clock::now() < deadline)
            std::this_thread::yield();
        Require(!broker->HasPendingFileWork(), "shutdown must release workers when I/O completes");
    } catch (const std::exception &error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
