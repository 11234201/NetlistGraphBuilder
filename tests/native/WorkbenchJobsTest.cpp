#include <sys/types.h>
#include <unistd.h>
// Bind only the header-only launcher's calls to these test hooks. The
// standard library uses real I/O even on linkers without GNU --wrap.
namespace ngb {
int open(const char *, int, mode_t = 0);
ssize_t pread(int, void *, size_t, off_t);
int fsync(int);
}
#include "WorkbenchTransport.h"
#include "StartupIr.h"
#include <atomic>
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
    Require(files.OpenInput(sibling / "outside.v",true,1024,1024)->ReadBytes(0) == "module outside; endmodule\n",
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
    denied([&] { files.OpenInput(root / "state",true,1024,1024); });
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
int ngb::open(const char *path, int flags, mode_t mode) {
    if (flags & O_DIRECTORY) listing.Enter();
    else if ((flags & O_NOFOLLOW) && (flags & O_NONBLOCK)) reading.Enter();
    return ::open(path, flags, mode);
}
ssize_t ngb::pread(int fd, void *buffer, size_t count, off_t offset) {
    const auto bytes = ::pread(fd, buffer, count, offset);
    chunks.Enter();
    return bytes;
}
int ngb::fsync(int fd) {
    writing.Enter();
    if (failSync) { errno = EIO; return -1; }
    return ::fsync(fd);
}

// The test executable doubles as a parser peer so the real private stream,
// child lifetime and premature EOF paths are exercised without a JS engine.
static int TestParser() {
    const auto *sentinel = std::getenv("NGB_TEST_PRIVATE_FD");
    Require(sentinel && fcntl(std::atoi(sentinel), F_GETFD) < 0 && errno == EBADF, "Parser inherited a host descriptor");
    std::string header;
    std::getline(std::cin, header);
    auto input = Json::parse(header);
    const auto name = ngb::Field(input,"name");
    const auto kind = ngb::Field(input, "kind");
    const bool netlist = kind == "netlist" || (kind == "auto" && name == "pasted input");
    const bool target = input.contains("target");
    Require(input.size() == (target ? 7 : 6) && input.at("version") == 1 &&
            (!target || (netlist && input.at("target").is_object())),
            "Unexpected parser descriptor");
    if (name == "stall.lib") {
        for (;;) pause();
    }
    const std::string text(std::istreambuf_iterator<char>(std::cin), {});
    Require(input.at("size") == text.size() && text == (netlist ? "module net_secret; endmodule" :
            kind == "liberty" ? "library(secret){}" : "secret-attachment"),
            "Parser input was truncated or replaced");
    Require(input.at("compressed") == (name == "sample.LIB.GZ"), "Wrong gzip flag");
    if (target && ngb::Field(input.at("target"),"module") == "absent") {
        Json error = {{"name","Error"}, {"message","Module not found in netlist"}, {"code","startup.module-not-found"},
                      {"stack","parse_text.js:10:2"}};
        std::cout << Json{{"error",error}} << std::endl;
        return 1;
    }
    if (name == "invalid.lib") {
        Json error = {{"name","SyntaxError"}, {"message","Missing closing brace"}, {"code","liberty.syntax-error"},
                      {"line",2}, {"column",9}, {"stack","file:///hidden/src/parser/liberty_lexer.js:1:9"},
                      {"diagnostic",{{"line",6},{"column",1},{"file","/hidden/input"},{"source",text}}},
                      {"cause",{{"message","Bad token"}}}, {"source",text}};
        std::cout << Json{{"error",error}} << std::endl;
        return 1;
    }
    if (name == "big.lib") {
        std::cout << std::string(256 * 1024 + 129, 'x') << std::endl;
        return 0;
    }
    const auto emit = [&](unsigned index, bool done) {
        Json frame = {{"id",name == "wrong.lib" ? Json("another-job") : input.at("id")},
                      {"index",index}, {"kind",input.at("kind")}, {"version",1}, {"done",done}, {"tokens",Json::array({0})},
                      {"byteLength",3}, {"checksum",30474473}};
        if (name == "empty.lib") frame["tokens"].clear();
        if (name == "zero.lib") frame["byteLength"] = 0;
        if (name == "wrong-kind.v") frame["kind"] = "liberty";
        std::cout << Json{{"frame",frame}} << std::endl;
    };
    if (name == "exit.lib" || name == "wrong.lib") {
        emit(0, true);
        return name == "exit.lib" ? 1 : 0;
    }
    emit(0, false);
    emit(1, true);
    return 0;
}

template <typename Reject>
static void VerifyNetlistIr(const fs::path &root, Reject reject) {
    const auto base = root / "workspace";
    auto broker = std::make_shared<ngb::WorkbenchBroker>(
        ngb::WorkbenchFiles({base.string()}, root / "state", root / "private", root / "logs"),
        (root / "state").string(), "netlist", +[] { return now.load(); });
    const auto join = [&](Json identity = Json::object()) {
        identity.update(Json{{"version",1},{"op","join"},{"token",broker->m_pair},{"fileIr",1},{"reload",true}});
        return broker->Handle(identity,false);
    };
    auto page = join();
    const auto peer = join();
    const auto send = [&](const std::string &op, Json fields = Json::object(), bool other = false) {
        fields.update(other ? peer : page);
        fields.update(Json{{"version",1},{"op",op}});
        return broker->Handle(fields,false);
    };
    const auto issue = [&](Json args) {
        return broker->Handle({{"version",1},{"op","command"},{"argv",args},{"cwd",base.string()},
                               {"page",page.at("page")}},true);
    };
    const std::string secret = "module net_secret; endmodule";
    for (const auto *name : {"first.V","second.Sv","changed.v","wrong-kind.v","inline.sv"})
        std::ofstream(base / name) << secret;
    std::ofstream(root / "external.v") << secret;
    std::ofstream(base / "cells.lib") << "library(secret){}";
    const auto begin = [&](Json argv, Json args = Json::array()) {
        const auto receipt = issue(argv);
        Require(receipt.at("status") == "queued", "Netlist request was not queued");
        auto job = send("poll").at("job");
        const auto id = job.at("id");
        const auto files = send("inputs",{{"id",id}}).at("files");
        const auto wire = Json::array({job,files}).dump();
        Require(job.at("args") == args && !job.at("opts").contains("name") &&
                wire.find(secret) == std::string::npos && wire.find(root.string()) == std::string::npos &&
                wire.find("secret-attachment") == std::string::npos && !job.at("opts").contains("text"),
                "Netlist command exposed original text or lost its selector");
        for (const auto &file : files) {
            const auto source = file.at("source");
            const auto kind = ngb::Field(source,"kind");
            const bool recoverable = kind == "netlist" || kind == "aig" || kind == "level" || kind == "auto";
            const auto ref = ngb::Field(source, "serverRef");
            Require(source.at("compressed") == false && source.at("version") == 1 &&
                    source.size() == (recoverable ? 6 : 5) && source.contains("size") && file.size() == 2 &&
                    (recoverable ? ref.size() == 32 && ref != source.at("id") : ref.empty()),
                    "Incorrect file descriptor or recovery capability");
        }
        send("grant",{{"id",id}});
        return Json{{"id",id},{"files",files}};
    };
    const auto fields = [](const Json &job, unsigned index = 0) {
        return Json{{"id",job.at("id")},{"inputId",job.at("files").at(index).at("source").at("id")}};
    };
    const auto pull = [&](Json request, int index, const std::string &op = "input-ir") {
        request["index"] = index;
        for (int i = 0; i < 6; ++i) {
            auto reply = send(op,request);
            if (reply.contains("frame")) return reply.at("frame");
        }
        throw std::runtime_error("Netlist parser failed to respond");
    };
    const auto ack = [&](const Json &job) { send("ack",{{"id",job.at("id")},{"result",Json::object()}}); };
    auto job = begin({"files","import",(base / "first.V").string(),"cells.lib","second.Sv"});
    const auto first = job["files"][0]["source"], second = job["files"][2]["source"];
    for (unsigned i = 0; i < 3; ++i) {
        const auto kind = i == 1 ? "liberty" : "netlist";
        Require(pull(fields(job,i),0).at("kind") == kind && pull(fields(job,i),1).at("done") == true,
                "Mixed inputs were reordered or decoded as a different kind");
    }
    ack(job);
    job = begin({"compare","design","B","--text",secret},Json::array({"B"}));
    Require(job["files"][0]["name"] == "pasted input" && job["files"][0]["source"]["kind"] == "auto",
            "Unnamed design text must use shared classification");
    const auto pasted = job["files"][0]["source"];
    pull(fields(job),0);
    pull(fields(job),1);
    ack(job);
    job = begin({"design","add","--text",secret,"--name",(base / "inline.sv").string()});
    const auto named = job["files"][0]["source"];
    ack(job);
    job = begin({"design","open",(root / "external.v").string(),"changed.v","wrong-kind.v"});
    const auto external = job["files"][0]["source"], changed = job["files"][1]["source"];
    pull(fields(job,1),0);
    std::ofstream(base / "changed.v") << "changed";
    reject("FILE_CHANGED",[&] { pull(fields(job,1),1); });
    reject("INVALID_IR",[&] { pull(fields(job,2),0); });
    ack(job);

    const auto submit = issue({"files","submit"}).at("requestId");
    Require(send("poll").at("job").at("id") == submit, "Unexpected picker task");
    send("grant",{{"id",submit}});
    const auto selection = send("picker-files",{{"id",submit},
        {"argv",{"compare","design","A",(base / "second.Sv").string()}}});
    Require(selection.at("args") == Json::array({"A"}) && selection.dump().find(root.string()) == std::string::npos &&
            selection.at("files")[0].at("source").at("kind") == "netlist", "Picker lost Compare side or exposed a path");
    ack({{"id",submit}});

    const auto sized = [&](const char *name, size_t bytes) {
        const auto path = base / name;
        std::ofstream(path).close();
        fs::resize_file(path,bytes);
    };
    sized("full.v",16U << 20);
    sized("half.sv",8U << 20);
    sized("over.v",(16U << 20) + 1);
    sized("large.lib",25U << 20);
    job = begin({"files","import","full.v","large.lib","half.sv"});
    ack(job);
    for (const Json argv : {Json{"design","open","over.v"},Json{"files","import","full.v","first.V","half.sv"}})
        Require(issue(argv).at("error").at("code") == "FILE_LIMIT", "Oversized netlist crossed preflight");

    const auto restore = [&](const Json &source, bool other = false) {
        return send("restore-open",{{"serverRef",source.at("serverRef")}},other).at("file");
    };
    reject("ACCESS_DENIED",[&] { restore(first); });
    page = join(page);
    reject("ACCESS_DENIED",[&] { restore(first,true); });
    reject("ACCESS_DENIED",[&] { restore(external); });
    reject("ACCESS_DENIED",[&] { restore(pasted); });
    reject("ACCESS_DENIED",[&] { restore(named); });
    reject("ACCESS_DENIED",[&] { restore({{"serverRef",(base / "first.V").string()}}); });
    reject("FILE_CHANGED",[&] { restore(changed); });
    const auto open = [&](const Json &source) {
        auto file = restore(source);
        const auto next = file.at("source");
        Require(next.at("serverRef") == source.at("serverRef") && next.at("id") != source.at("id") &&
                file.dump().find(root.string()) == std::string::npos, "Session reused a transient grant or exposed a path");
        return Json{{"id",next.at("serverRef")},{"inputId",next.at("id")}};
    };
    // Restore has its own cancellable slot even with a normal job executing.
    job = begin({"design","open","second.Sv"});
    auto old = open(first);
    chunks.Arm();
    auto pulling = std::async(std::launch::async,[&] {
        reject("CANCELLED",[&] { pull(old,0,"restore-ir"); });
    });
    chunks.WaitForEntry();
    auto current = open(second);
    chunks.Release();
    pulling.get();
    for (const auto *key : {"path","text","argv"}) {
        Json tampered = {{"serverRef",first.at("serverRef")},{key,"first.V"}};
        reject("ACCESS_DENIED",[&] { send("restore-open",tampered); });
    }
    reject("ACCESS_DENIED",[&] { send("restore-close",old); });
    reject("ACCESS_DENIED",[&] { send("restore-ir",current,true); });
    reject("INVALID_ARGUMENT",[&] { pull(current,1,"restore-ir"); });
    const auto frame = pull(current,0,"restore-ir");
    Require(frame == pull(current,0,"restore-ir") && pull(current,1,"restore-ir").at("done") == true,
            "Restored frames were not replayable");
    Require(send("restore-close",current).empty(), "Restore close returned data");
    reject("ACCESS_DENIED",[&] { pull(current,1,"restore-ir"); });
    pull(fields(job),0);
    pull(fields(job),1);
    ack(job);
    Require(!send("poll").contains("job"), "Restores entered the normal command queue");
    old = open(first);
    page = join(page);
    reject("ACCESS_DENIED",[&] { pull(old,0,"restore-ir"); });
    auto stale = open(second);
    pull(stale,0,"restore-ir");
    std::ofstream(base / "second.Sv") << "changed";
    reject("FILE_CHANGED",[&] { pull(stale,1,"restore-ir"); });
    reject("ACCESS_DENIED",[&] { send("restore-close",stale); });
    old = open(first);
    now += 30000;
    send("pulse");
    now += 15000;
    reject("ACCESS_DENIED",[&] { pull(old,0,"restore-ir"); });
    now = 1000;
    for (int i = 0; i < 4; ++i) {
        Json args = {"design","open"};
        for (int n = 0; n < 64; ++n) args.push_back("first.V");
        job = begin(args);
        ack(job);
    }
    page = join(page);
    reject("ACCESS_DENIED",[&] { restore(first); });
    send("restore-close",open(job.at("files")[0].at("source")));
    for (const auto *name : {"setup.RPT","setup.StA","setup.log","setup.timing","view.JSON","custom.data",
                             "one.Dot","two.BLIF","old.aag","old.AIG","report.Level","table.csv","table.tsv"})
        std::ofstream(base / name) << "secret-attachment";
    job = begin({"files","import","setup.RPT","first.V","setup.StA","cells.lib","setup.log","setup.timing","view.JSON"});
    size_t i = 0;
    for (const auto *kind : {"auto","netlist","auto","liberty","auto","auto","auto"}) {
        Require(pull(fields(job,i),0).at("kind") == kind && pull(fields(job,i),1).at("done") == true,
                "Mixed attachment type or order changed");
        ++i;
    }
    ack(job);
    for (const auto &[argv, kind] : std::vector<std::pair<Json,std::string>>{
             {{"timing","open","custom.data"},"timing"},
             {{"timing","add","--text","secret-attachment"},"timing"},
             {{"cell-config","import","--on-conflict","replace","--text","secret-attachment"},"cell-config"},
             {{"golden","load","--text","secret-attachment"},"golden"},
             {{"files","import","--name","view.json","--text","secret-attachment"},"auto"},
             {{"aig","open","--text","secret-attachment"},"aig"},
             {{"aig","add","custom.data"},"aig"},
             {{"level","open","custom.data"},"level"}}) {
        job = begin(argv);
        Require(pull(fields(job),0).at("kind") == kind && pull(fields(job),1).at("done") == true,
                "Explicit attachment kind changed");
        ack(job);
    }
    const std::vector<std::string> expected = {"aig","aig","aig","aig","level","auto","auto"};
    job = begin({"design","add","one.Dot","two.BLIF","old.aag","old.AIG","report.Level","table.csv","table.tsv"});
    const auto designFiles = job.at("files");
    for (size_t n = 0; n < expected.size(); ++n)
        Require(pull(fields(job,n),0).at("kind") == expected[n] && pull(fields(job,n),1).at("done") == true,
                "Design import classified a graph or ambiguous table incorrectly");
    ack(job);
    page = join(page);
    for (size_t n = 0; n < expected.size(); ++n) {
        auto restored = open(designFiles[n].at("source"));
        Require(pull(restored,0,"restore-ir").at("kind") == expected[n], "Restore changed the original parser");
        send("restore-close",restored);
    }
    for (const Json argv : {Json{"timing","open","over.v"},Json{"files","import","full.v","setup.log","half.sv"}})
        Require(issue(argv).at("error").at("code") == "FILE_LIMIT", "Oversized attachment crossed preflight");
    broker->BeginShutdown();
}

template <typename Reject>
static void VerifyStartupIr(const fs::path &root, Reject reject) {
    const auto base = root / "workspace";
    const ngb::WorkbenchFiles files({base.string()},root / "state",root / "private",root / "logs");
    using Paths = ngb::StartupIr::Paths;
    const Paths paths = {{"netlist",root / "external.v"},{"timing",base / "setup.log"},{"cellConfig",base / "view.JSON"}};
    const Json target = {{"module","net_secret"},{"focus",std::string(5000,'a')},{"fanoutDepth",0}};
    const auto diagnostic = reject("startup.module-not-found",[&] {
        ngb::StartupIr invalid(files,paths,{{"module","absent"}});
    });
    Require(diagnostic.at("inputDiagnostic").at("stack") == "parse_text.js:10:2", "Lost startup target error");
    const auto missing = reject("ENOENT",[&] {
        ngb::StartupIr invalid(files,{{"timing",base / "missing.rpt"}},target);
    });
    Require(missing.dump().find(root.string()) == std::string::npos, "Missing startup file exposed a path");
    std::ofstream(root / "private" / "protected") << "secret-attachment";
    reject("ACCESS_DENIED",[&] { ngb::StartupIr invalid(files,{{"timing",root / "private" / "protected"}},target); });
    reject("FILE_LIMIT",[&] { ngb::StartupIr invalid(files,{{"timing",base / "over.v"}},target); });
    reject("FILE_LIMIT",[&] {
        ngb::StartupIr invalid(files,{{"netlist",base / "full.v"},{"timing",base / "half.sv"},
                                {"cellConfig",base / "view.JSON"}},target);
    });
    ngb::StartupIr startup(files,paths,target);
    const auto token = startup.Activate(0);
    const Json open = {{"version",1},{"op","startup-open"},{"startupIr",1},{"token",token}};
    for (const auto &key : {"startupIr","token"}) {
        auto invalid = open;
        invalid.erase(key);
        reject("ACCESS_DENIED",[&] { startup.Handle(invalid,1); });
    }
    const auto first = startup.Handle(open,1), other = startup.Handle(open,1);
    const auto inputs = first.at("inputs");
    const auto source = inputs.at("netlist").at("source");
    Require(first.at("version") == 2 && first.at("target") == target && first.at("access") != other.at("access") &&
            inputs == other.at("inputs") && inputs.at("cellConfig").at("source").at("kind") == "cell-config" &&
            inputs.at("timing").at("source").at("kind") == "timing" && source.at("kind") == "netlist" &&
            source.at("serverRef") != source.at("id") && first.dump().find(root.string()) == std::string::npos &&
            first.dump().find("secret-attachment") == std::string::npos && first.dump().find(token) == std::string::npos,
            "Startup manifest leaked authority or lost target or inputs");
    fs::remove(root / "external.v");
    Json request = {{"version",1},{"op","startup-ir"},{"access",first.at("access")},{"inputId",source.at("id")},{"index",0}};
    const auto frame = startup.Handle(request,2);
    Require(frame.at("frame").at("kind") == "netlist" && frame == startup.Handle(request,3), "Startup replay failed");
    for (const Json invalid : {Json{{"index",-1}},Json{{"index",2}},Json{{"index",false}},
                               Json{{"inputId",source.at("serverRef")}},Json{{"access",token}}}) {
        auto malformed = request;
        malformed.update(invalid);
        reject("ACCESS_DENIED",[&] { startup.Handle(malformed,4); });
    }
    const Json close = {{"version",1},{"op","startup-close"},{"access",first.at("access")}};
    Require(startup.Handle(close,5).empty(), "Startup close returned data");
    reject("ACCESS_DENIED",[&] { startup.Handle(request,6); });
    request["access"] = other.at("access");
    request["index"] = 1;
    Require(startup.Handle(request,45000).at("frame").at("done") == true, "Other startup reader was interrupted");
    for (int i = 0; i < 63; ++i) startup.Handle(open,45000);
    reject("QUEUE_FULL",[&] { startup.Handle(open,45000); });
    startup.Expire(90000);
    reject("ACCESS_DENIED",[&] { startup.Handle(request,90000); });
    request["access"] = startup.Handle(open,599999).at("access");
    reject("ACCESS_DENIED",[&] { startup.Handle(open,600000); });
    Require(startup.Handle(request,600001).contains("frame"), "Ticket expiration interrupted an active reader");
    reject("ACCESS_DENIED",[&] { startup.Handle(request,645001); });
}

static void VerifyFileIr(const fs::path &root) {
    auto broker = std::make_shared<ngb::WorkbenchBroker>(
        ngb::WorkbenchFiles({root.string()}, root / "state", root / "private", root / "logs"),
        (root / "state").string(), "ir");
    const auto join = [&](int version) {
        return broker->Handle({{"version",1},{"op","join"},{"token",broker->m_pair},{"fileIr",version}},false);
    };
    const auto page = join(1), peer = join(1), legacy = join(0);
    Require(page.at("fileInput") == "ir-v1" && !legacy.contains("fileInput"), "Wrong IR capability response");
    const auto send = [&](const std::string &op, Json fields = Json::object(), bool other = false) {
        fields.update(other ? peer : page);
        fields.update(Json{{"version",1},{"op",op}});
        return broker->Handle(fields,false);
    };
    const auto issue = [&](Json args, const Json &who) {
        return broker->Handle({{"version",1},{"op","command"},{"argv",args},{"cwd",root.string()},
                               {"page",who.at("page")}},true);
    };
    const auto reject = [&](const char *code, const auto &action) -> Json {
        try { action(); }
        catch (const ngb::WorkbenchError &e) {
            Require(e.m_code == code, ("Expected " + std::string(code) + ", got " + e.m_code).c_str());
            return ngb::WorkbenchFailure(e).at("error");
        }
        throw std::runtime_error("Unexpectedly accepted an invalid IR request");
    };
    Require(issue({"liberty","load","x.lib"},legacy)["error"]["code"] == "UNAVAILABLE", "Legacy page accepted IR");
    const auto previous = broker->Handle({{"version",1},{"op","join"},{"token",broker->m_pair},
        {"libertyIr",1},{"netlistIr",1},{"attachmentIr",1}},false);
    Require(!previous.contains("fileInput") && issue({"files","import","top.v"},previous)["error"]["code"] == "UNAVAILABLE",
            "An obsolete page negotiated file input");
    const auto missing = issue({"liberty","load","missing.lib"},page);
    Require(missing.at("error").at("code") == "ENOENT" && missing.dump().find(root.string()) == std::string::npos,
            "IR error disclosed an absolute path");
    const std::string secret = "library(secret){}";
    const auto start = [&](const std::string &name) {
        const auto file = root / name;
        std::ofstream(file) << secret;
        auto args = Json::array({"files","import",file.string()});
        if (name == "inline.lib") args = {"liberty","load","--name",file.string(),"--text",secret};
        auto receipt = issue(args,page);
        auto job = send("poll").at("job");
        auto inputs = send("inputs",{{"id",job.at("id")}}).at("files");
        const auto serialized = Json::array({job,inputs}).dump();
        const auto source = inputs[0].at("source");
        Require(receipt.at("requestId") == job.at("id") && job.at("args").empty() &&
                serialized.find(secret) == std::string::npos && serialized.find(root.string()) == std::string::npos &&
                source.size() == 5 && source.at("kind") == "liberty" && source.at("version") == 1,
                "IR descriptor exposed controller input");
        Json fields = {{"id",job.at("id")},{"inputId",source.at("id")},{"index",0}};
        reject("INVALID_STATE",[&] { send("input-ir",fields); });
        send("grant",fields);
        reject("INVALID_STATE",[&] { send("input-chunk",fields); });
        reject("ACCESS_DENIED",[&] { send("input-ir",fields,true); });
        return fields;
    };
    const auto read = [&](Json fields, int index) {
        fields["index"] = index;
        for (int i = 0; i < 6; ++i) {
            auto packet = send("input-ir",fields);
            if (!packet.value("pending",false)) return packet.at("frame");
        }
        throw std::runtime_error("Timed out waiting for test IR");
    };
    const auto finish = [&](Json fields, const std::string &code = "") {
        if (code.empty()) fields["result"] = Json::object();
        else fields["error"] = {{"code",code}};
        const auto response = send("ack",fields);
        Require(response == send("ack",fields), "Lost receipt was not replayable");
        reject("INVALID_STATE",[&] { send("input-ir",fields); });
    };
    for (const auto *name : {"sample.LIB.GZ", "inline.lib"}) {
        const auto request = start(name);
        reject("INVALID_ARGUMENT",[&] { read(request,1); });
        const auto first = read(request,0);
        Require(first.at("done") == false && first == read(request,0), "Frame retry advanced the parser");
        Require(read(request,1).at("done") == true, "Missing final frame");
        reject("INVALID_ARGUMENT",[&] { read(request,0); });
        finish(request);
    }
    for (const auto &entry : std::map<std::string,std::string>{{"invalid.lib","liberty.syntax-error"},
             {"empty.lib","INVALID_IR"}, {"zero.lib","INVALID_IR"},
             {"wrong.lib","INVALID_IR"}, {"big.lib","INVALID_IR"}, {"exit.lib","INPUT_WORKER_EXIT"}}) {
        const auto request = start(entry.first);
        auto detail = reject(entry.second.c_str(),[&] { read(request,0); });
        if (entry.first == "invalid.lib") {
            const auto diagnostic = detail.at("inputDiagnostic");
            Require(diagnostic.at("cause").at("message") == "Bad token" && diagnostic.at("line") == 2 &&
                    diagnostic.at("diagnostic") == Json{{"line",6},{"column",1}} &&
                    diagnostic.dump().find("liberty_lexer.js:1:9") != std::string::npos &&
                    diagnostic.dump().find("hidden") == std::string::npos &&
                    diagnostic.dump().find(secret) == std::string::npos, "Incorrect IR failure diagnostic");
        }
        reject("ACCESS_DENIED",[&] { read(request,0); });
        finish(request,entry.second);
    }
    auto request = start("changed.lib");
    read(request,0);
    std::ofstream(root / "changed.lib") << "changed";
    reject("FILE_CHANGED",[&] { read(request,1); });
    finish(request,"FILE_CHANGED");

    const auto submission = issue({"files","submit"},page);
    const auto submitId = send("poll").at("job").at("id");
    Require(submitId == submission.at("requestId"), "Unexpected picker parent");
    send("grant",{{"id",submitId}});
    const auto select = [&] {
        const auto path = (root / "sample.LIB.GZ").string();
        const auto selection = send("picker-files",{{"id",submitId},{"argv",{"files","import",path}}});
        Require(selection.dump().find(root.string()) == std::string::npos, "Picker disclosed a source path");
        return Json{{"id",submitId},{"inputId",selection.at("files")[0].at("source").at("id")},{"index",0}};
    };
    auto old = select();
    read(old,0);
    auto current = select();
    reject("ACCESS_DENIED",[&] { read(old,0); });
    read(current,0);
    read(current,1);
    finish(current);

    chunks.Arm();
    request = start("cancel.lib");
    auto pulling = std::async(std::launch::async,[&] { reject("CANCELLED",[&] { read(request,0); }); });
    chunks.WaitForEntry();
    send("pulse",Json::object(),true);
    finish(request,"CANCELLED");
    chunks.Release();
    pulling.get();
    const auto drain = [&] {
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(3);
        while (broker->HasPendingFileWork() && std::chrono::steady_clock::now() < deadline)
            std::this_thread::sleep_for(std::chrono::milliseconds(5));
        Require(!broker->HasPendingFileWork(), "Parser child outlived an expired request");
    };
    drain();
    {
        // No registry Close() here. A failing publication check must wake
        // the producer and release its source without waiting for expiry.
        const auto path = root / "verify.lib";
        std::ofstream(path) << secret;
        ngb::WorkbenchFiles store({root.string()}, root / "state", root / "private", root / "logs");
        auto source = store.OpenInput(path, true, 1024, 64);
        std::weak_ptr<ngb::WorkbenchInput> pinned = source;
        auto workers = std::make_shared<std::atomic<unsigned>>(0);
        auto transfer = std::make_shared<ngb::FileIrJob>(workers, std::move(source), "verify", "liberty", false);
        const auto pull = [&](unsigned index) {
            for (int i = 0; i < 6; ++i)
                if (transfer->ReadFrame(index).contains("frame")) return;
            throw std::runtime_error("Timed out waiting for file verification");
        };
        pull(0);
        std::ofstream(path) << "changed";
        reject("FILE_CHANGED",[&] { pull(1); });
        reject("FILE_CHANGED",[&] { pull(1); });
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(3);
        while (workers->load() && std::chrono::steady_clock::now() < deadline)
            std::this_thread::sleep_for(std::chrono::milliseconds(5));
        Require(!workers->load() && pinned.expired(), "Verification failure pinned a parser or descriptor");
        reject("FILE_CHANGED",[&] { pull(0); });
    }
    {
        auto workers = std::make_shared<std::atomic<unsigned>>(0);
        auto source = std::make_shared<ngb::WorkbenchInput>("inline.lib",secret,64);
        auto transfer = std::make_shared<ngb::FileIrJob>(workers, source, "expire", "liberty", false);
        const auto later = [] { return std::chrono::steady_clock::now() + std::chrono::seconds(46); };
        transfer->ExpireReplay(later()); // Not started, no lease.
        for (unsigned i = 0; i < 2; ++i) {
            Json packet;
            do { packet = transfer->ReadFrame(i); } while (packet.value("pending",false));
            Require(packet.at("frame").at("index") == i, "Transfer expired before its first pull");
        }
        transfer->ExpireReplay(later());
        reject("INPUT_EXPIRED",[&] { transfer->ReadFrame(1); });
    }
    std::ofstream(root / "stall.lib") << std::string(2000000,'x');
    const auto stalled = issue({"files","import","stall.lib","stall.lib","stall.lib","stall.lib","stall.lib"},page);
    const auto stallId = send("poll").at("job").at("id");
    Require(stallId == stalled.at("requestId"), "Stalled job missing");
    const auto files = send("inputs",{{"id",stallId}}).at("files");
    send("grant",{{"id",stallId}});
    std::vector<std::future<Json>> outstanding;
    for (size_t i = 0; i < files.size(); ++i) {
        request = {{"id",stallId},{"inputId",files[i].at("source").at("id")},{"index",0}};
        if (i < 4) outstanding.push_back(std::async(std::launch::async,[&,request] { return send("input-ir",request); }));
    }
    for (auto &pending : outstanding)
        Require(pending.get().at("pending") == true, "A stalled parser did not return progress");
    reject("QUEUE_FULL",[&] { read(request,0); });
    reject("ACCESS_DENIED",[&] { read(request,0); });
    send("leave");
    Require(broker->Handle({{"version",1},{"op","status"},{"id",request.at("id")}},true).at("status") == "unknown",
            "Disconnected job acquired a false receipt");
    broker->BeginShutdown();
    drain();
    Require(waitpid(-1,nullptr,WNOHANG) < 0 && errno == ECHILD, "Parser child was not reaped");
    VerifyNetlistIr(root,reject);
    VerifyStartupIr(root,reject);
}

int main(int argc, char **argv) {
    try {
        Require(argc == 2, "Provide the workbench catalogue");
        if (std::string(argv[1]) == "--internal-file-ir") return TestParser();
        std::ifstream input(argv[1]);
        catalogue.assign(std::istreambuf_iterator<char>(input), {});
        Fixture fixture;
        auto &root = fixture.m_root;
        VerifyBrowsePaths(root);
        const auto sentinel = fcntl(STDOUT_FILENO, F_DUPFD, 10);
        Require(sentinel >= 0, "Cannot create descriptor sentinel");
        setenv("NGB_TEST_PRIVATE_FD", std::to_string(sentinel).c_str(), 1);
        VerifyFileIr(root);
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
                Json request = {{"op","join"},{"version",1},{"token",bounded->m_pair}};
                if (!index) request["fileIr"] = 1;
                auto identity = bounded->Handle(request,false);
                Require(index ? !identity.contains("fileInput") : identity.at("fileInput") == "ir-v1",
                        "Default file input negotiation changed an older page response");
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
        auto join = [&] { return broker->Handle({{"op","join"},{"version",1},{"token",broker->m_pair},{"fileIr",1}}, false); };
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
                page(streamPage,"input-ir",{{"id","stream-read"},{"inputId",source.at("id")},{"index",0}});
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
        const auto drained = std::chrono::steady_clock::now() + std::chrono::seconds(3);
        while (broker->HasPendingFileWork() && std::chrono::steady_clock::now() < drained)
            std::this_thread::sleep_for(std::chrono::milliseconds(5));
        Require(!broker->HasPendingFileWork(), "Disconnected parser must release its outstanding work");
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
            cmd({"design","open","changing.v"},id,a);
            page(a,"poll");
            const auto input = page(a,"inputs",{{"id",id}}).at("files").at(0).at("source");
            page(a,"grant",{{"id",id}});
            chunks.Arm();
            auto importing = std::async(std::launch::async, [&] {
                try {
                    Json packet;
                    do {
                        packet = page(a,"input-ir",{{"id",id},{"inputId",input.at("id")},{"index",0}});
                    } while (packet.value("pending",false));
                    return std::string("completed");
                } catch (const ngb::WorkbenchError &error) { return error.m_code; }
            });
            chunks.WaitForEntry();
            std::ofstream(changing) << std::string(id == "truncate" ? 20 : original.size(), 'b');
            chunks.Release();
            const auto code = importing.get();
            Require(code == "FILE_CHANGED", "Concurrent regeneration yielded a partial or mixed result");
            auto result = page(a,"ack",{{"id",id},{"error",{{"code",code}}}});
            Require(result.at("status") == "failed", "A changed source must not commit");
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
                    Require(details.at("operation") == "input-ir" && details.at("page") == a.at("page") &&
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
        close(sentinel);
        unsetenv("NGB_TEST_PRIVATE_FD");
    } catch (const std::exception &error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
