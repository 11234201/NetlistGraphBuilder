#include "YosysRtlilExtractor.hpp"
#include "SnapshotCatalog.hpp"
#include "Provider.hpp"
#include "SnapshotExtension.hpp"
#include "LoopbackHttpServer.hpp"
#include "kernel/yosys.h"
#include <chrono>
#include <cstdlib>
#include <limits>
#include <memory>
#include <thread>
#include <typeinfo>
#include <unistd.h>

namespace {

using namespace Yosys;
using namespace ngb;

void WriteBackgroundDiagnostic(const Json& record, std::exception_ptr original, const std::string& token) noexcept {
    try {
        Json safe = record;
        safe["timestamp"] = UtcNow();
        if (original) {
            try { std::rethrow_exception(original); }
            catch (const std::exception& error) {
                // RTTI describes the original exception without serializing an
                // untrusted what() message. The exception_ptr remains available
                // to an internal host debugger at this adapter boundary.
                auto nativeType = std::string(typeid(error).name());
                safe.At("details").At("error")["nativeType"] = nativeType.substr(0, 256);
            } catch (...) {
                safe.At("details").At("error")["nativeType"] = "non-standard exception";
            }
        }
        auto encoded = safe.Dump();
        // Request IDs are caller-controlled. Preserve their correlation unless
        // a caller copies the credential into one; redact its JSON spelling too.
        auto encodedToken = Json(token).Dump();
        encodedToken = encodedToken.substr(1, encodedToken.size() - 2);
        for (auto position = encoded.find(encodedToken); position != std::string::npos;
             position = encoded.find(encodedToken, position + 10)) encoded.replace(position, encodedToken.size(), "[redacted]");
        const auto line = "NGB_PROVIDER_DIAGNOSTIC " + encoded + "\n";
        // Yosys logging belongs to its main thread. A bounded OS write avoids
        // calling the host's non-thread-safe logger from a transport worker.
        if (line.size() <= 4096) {
            const auto written = write(STDERR_FILENO, line.data(), line.size());
            if (written < 0) return; // A diagnostic sink cannot mask the operation.
        }
    } catch (...) {}
}

struct ProviderRuntime {
    SnapshotCatalog m_catalog;
    Provider m_provider;
    LoopbackHttpServer m_server;

    ProviderRuntime(std::size_t retained, std::size_t bytes, std::string token)
        : m_catalog(retained, bytes), m_provider(m_catalog,
              [this](const std::string& method, const Json& params, const RequestCancelToken& cancelToken) {
                  return DispatchSnapshotExtension(m_catalog, method, params, cancelToken);
              }), m_server(m_provider, m_catalog, token) {
        const auto sink = [credential = std::move(token)](const Json& record, std::exception_ptr original) {
            WriteBackgroundDiagnostic(record, original, credential);
        };
        m_server.SetDiagnosticSink(sink);
        m_provider.SetDiagnosticSink(sink);
    }
    ~ProviderRuntime() { m_server.Stop(); }
};

std::unique_ptr<ProviderRuntime> runtime;

struct CommandOptions {
    std::size_t m_retained = 8;
    std::size_t m_bytes = 256 * 1024 * 1024;
    unsigned m_holdMs = 0;
    std::string m_sourcePass = "explicit-publish";
};

std::size_t ParseUnsigned(const std::string& value, std::size_t minimum, std::size_t maximum) {
    if (value.empty() || value.size() > 20)
        throw ExtractionError("YOSYS_PROVIDER_OPTIONS", "Provider numeric option is invalid");
    std::size_t number = 0;
    for (unsigned char ch : value) {
        if (ch < '0' || ch > '9' || number > (maximum - (ch - '0')) / 10)
            throw ExtractionError("YOSYS_PROVIDER_OPTIONS", "Provider numeric option is outside the allowed range");
        number = number * 10 + (ch - '0');
    }
    if (number < minimum || number > maximum)
        throw ExtractionError("YOSYS_PROVIDER_OPTIONS", "Provider numeric option is outside the allowed range");
    return number;
}

CommandOptions ParseOptions(const std::vector<std::string>& args, bool starting) {
    CommandOptions options;
    for (std::size_t index = 1; index < args.size(); ++index) {
        if (index + 1 == args.size())
            throw ExtractionError("YOSYS_PROVIDER_OPTIONS", "Provider options require an explicit value");
        const auto& option = args[index];
        const auto& value = args[++index];
        if (option == "-retain" && starting) options.m_retained = ParseUnsigned(value, 1, 128);
        else if (option == "-bytes" && starting) options.m_bytes = ParseUnsigned(value, 1024, 1024ULL * 1024 * 1024);
        else if (option == "-hold-ms" && !starting) options.m_holdMs = static_cast<unsigned>(ParseUnsigned(value, 0, 3000));
        else if (option == "-source-pass") {
            if (value.empty() || value.size() > 256)
                throw ExtractionError("YOSYS_PROVIDER_OPTIONS", "Provider source-pass metadata exceeds the allowed size");
            options.m_sourcePass = value;
        } else throw ExtractionError("YOSYS_PROVIDER_OPTIONS", "Unsupported Provider command option");
    }
    return options;
}

void ReportFailure(const char* operation, const std::exception& error, bool snapshotCommitted = false) noexcept {
    try {
        std::string code = "YOSYS_PROVIDER_FAILED", message = "Provider operation failed; published snapshots were preserved";
        std::string errorType = std::string(typeid(error).name()).substr(0, 256);
        std::string location = "YosysPluginEntry";
        if (const auto* failure = dynamic_cast<const ExtractionError*>(&error)) {
            code = failure->m_code;
            message = failure->what();
            errorType = "ExtractionError";
        } else if (const auto* failure = dynamic_cast<const ProviderError*>(&error)) {
            code = failure->m_code;
            message = failure->what();
            errorType = "ProviderError";
            location = failure->m_location;
        } else if (dynamic_cast<const std::bad_alloc*>(&error)) {
            errorType = "std::bad_alloc";
            message = "Provider allocation failed; published snapshots were preserved";
        }
        // Only fixed adapter-owned messages enter this owner diagnostic. In
        // particular, never dump args, DB objects, environment values or token.
        auto details = Json::Object{{"operation", operation}, {"code", code},
            {"documentRevision", runtime ? runtime->m_catalog.CurrentRevision() : std::uint64_t(0)},
            {"location", location}, {"preservedSnapshots", true}, {"snapshotCommitted", snapshotCommitted},
            {"error", Json::Object{{"name", errorType}, {"message", message}}}};
        auto record = Json(Json::Object{{"timestamp", UtcNow()}, {"level", snapshotCommitted ? "warning" : "error"}, {"phase", "provider"},
            {"message", snapshotCommitted ? "Snapshot committed; revision notification failed" : "Yosys Provider command failed"}, {"details", std::move(details)}}).Dump();
        log("NGB_PROVIDER_DIAGNOSTIC %s\n", record.c_str());
        log_flush();
    } catch (...) {
        // Diagnostics may not replace the error or terminate host shutdown.
    }
}

void NotifyRevision(ProviderRuntime& target, std::uint64_t revision) noexcept {
    try { target.m_server.PublishRevision(revision); }
    catch (const std::exception& error) { ReportFailure("yosys.provider.notify-revision", error, true); }
    catch (...) {
        const std::runtime_error error("Unknown revision notification failure");
        ReportFailure("yosys.provider.notify-revision", error, true);
    }
}

std::uint64_t Publish(ProviderRuntime& target, RTLIL::Design* design, const CommandOptions& options) {
    SnapshotCatalog::WriteGuard writing(target.m_catalog);
    if (options.m_holdMs) std::this_thread::sleep_for(std::chrono::milliseconds(options.m_holdMs));
    return target.m_catalog.Publish(ExtractYosysDesign(design, options.m_sourcePass));
}

enum class Command { Start, Publish, Status, Stop };

class ProviderCommand : public Pass {
public:
    ProviderCommand(const char* name, const char* description, Command command)
        : Pass(name, description), command_(command) {}

    void help() override {
        log("\n");
        log("    ngb_provider_start [-retain 1..128] [-bytes 1024..1073741824]\n");
        log("                       [-source-pass label]\n");
        log("    ngb_provider_publish [-source-pass label] [-hold-ms 0..3000]\n");
        log("    ngb_provider_status\n");
        log("    ngb_provider_stop\n\n");
        log("Read-only in-process Provider. Run hierarchy -top and proc first.\n");
        log("NGB_PROVIDER_TOKEN is required in the environment. The server binds\n");
        log("127.0.0.1 with an OS-assigned port. No DB mutation or export occurs.\n");
        log("-hold-ms is an owner-only bounded diagnostic control for busy tests.\n\n");
    }

    void execute(std::vector<std::string> args, RTLIL::Design* design) override {
        const char* operation = command_ == Command::Start ? "yosys.provider.start" : command_ == Command::Publish ? "yosys.provider.publish" :
            command_ == Command::Status ? "yosys.provider.status" : "yosys.provider.stop";
        try {
            Execute(args, design);
        } catch (const std::exception& error) {
            ReportFailure(operation, error);
            // Generic host-facing text prevents accidental exception text from
            // carrying netlist data or credentials into the Yosys log.
            log_cmd_error("NGB Provider operation failed; see NGB_PROVIDER_DIAGNOSTIC.\n");
        } catch (...) {
            const std::runtime_error error("Unknown Provider failure");
            ReportFailure(operation, error);
            log_cmd_error("NGB Provider operation failed; see NGB_PROVIDER_DIAGNOSTIC.\n");
        }
    }

private:
    void Execute(const std::vector<std::string>& args, RTLIL::Design* design) {
        if (command_ == Command::Start) {
            if (runtime) throw ExtractionError("YOSYS_PROVIDER_ALREADY_STARTED", "Provider is already running");
            auto options = ParseOptions(args, true);
            const char* token = std::getenv("NGB_PROVIDER_TOKEN");
            if (token == nullptr || std::string(token).size() < 16 || std::string(token).size() > 4096)
                throw ExtractionError("YOSYS_PROVIDER_TOKEN_REQUIRED", "NGB_PROVIDER_TOKEN must contain 16 to 4096 bytes");
            auto candidate = std::make_unique<ProviderRuntime>(options.m_retained, options.m_bytes, token);
            auto revision = Publish(*candidate, design, options);
            auto port = candidate->m_server.Start();
            runtime = std::move(candidate);
            NotifyRevision(*runtime, revision);
            log("NGB_PROVIDER_READY {\"host\":\"127.0.0.1\",\"port\":%u,\"revision\":%llu}\n", unsigned(port), static_cast<unsigned long long>(revision));
            log_flush();
        } else if (command_ == Command::Publish) {
            if (!runtime) throw ExtractionError("YOSYS_PROVIDER_NOT_STARTED", "Start the Provider before publishing");
            auto options = ParseOptions(args, false);
            auto revision = Publish(*runtime, design, options);
            NotifyRevision(*runtime, revision);
            log("NGB_PROVIDER_PUBLISHED {\"revision\":%llu}\n", static_cast<unsigned long long>(revision));
            log_flush();
        } else {
            if (args.size() != 1)
                throw ExtractionError("YOSYS_PROVIDER_OPTIONS", "Status and stop accept no options");
            if (command_ == Command::Stop) {
                runtime.reset();
                log("NGB_PROVIDER_STOPPED\n");
                log_flush();
            } else {
                log("NGB_PROVIDER_STATUS {\"running\":%s,\"port\":%u,\"revision\":%llu}\n", runtime && runtime->m_server.Port() != 0 ? "true" : "false",
                    runtime ? unsigned(runtime->m_server.Port()) : 0U,
                    static_cast<unsigned long long>(runtime ? runtime->m_catalog.CurrentRevision() : 0));
                log_flush();
            }
        }
    }

    Command command_;
};

ProviderCommand startCommand("ngb_provider_start", "start the read-only NGB Provider", Command::Start);
ProviderCommand publishCommand("ngb_provider_publish", "publish an immutable NGB snapshot", Command::Publish);
ProviderCommand statusCommand("ngb_provider_status", "show NGB Provider lifecycle status", Command::Status);
ProviderCommand stopCommand("ngb_provider_stop", "stop and join the NGB Provider", Command::Stop);

} // namespace
