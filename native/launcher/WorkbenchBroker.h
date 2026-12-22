#pragma once
#include "WorkbenchFiles.h"
#ifdef NGB_FILE_IR
#include "FileIrJob.h"
#include <cstdlib>
#endif
#include "embedded_assets.hpp"
#include "TerminalLog.h"
#include "WorkbenchEvents.h"
#include <mutex>
#include <map>
#include <chrono>
#include <deque>
#include <condition_variable>
#include <memory>
#include <thread>

namespace ngb {
// A previously authenticated long poll interrupted by leave/reload/shutdown.
// A request arriving with an already stale identity is still an ordinary failure.
struct InterruptedWorkbenchPoll : WorkbenchError {
    InterruptedWorkbenchPoll() : WorkbenchError("PAGE_UNAVAILABLE", "Page connection expired") {}
};
constexpr size_t defaultWorkbenchIdlePollLimit = 16;
inline long long WorkbenchNow() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::steady_clock::now().time_since_epoch())
        .count();
}
inline std::string Field(const Json &value, const std::string &key, const std::string &fallback = "") {
    return value.contains(key) && value.at(key).is_string() ? value.at(key).get<std::string>() : fallback;
}
inline Json Completed(Json result, Json page = nullptr) {
    return {{"version", 1}, {"protocolVersion", 1}, {"status", "committed"},
            {"page", page}, {"pageId", page},       {"result", std::move(result)}};
}
struct WorkbenchCommand {
    std::string m_name;
    Json m_args = Json::array(), m_options = Json::object();
};
inline const Json &CommandCatalogue() {
    static const auto catalogue = []() {
        auto asset = findEmbeddedAsset("src/contracts/workbench_commands.json");
        if (!asset)
            throw WorkbenchError("CATALOGUE_MISSING", "Missing command catalogue");
        return Json::parse(asset->data, asset->data + asset->size);
    }();
    return catalogue;
}
inline const Json *WorkbenchDefinition(const std::string &name) {
    const auto &rows = CommandCatalogue().at("commands");
    auto row = std::find_if(rows.begin(), rows.end(), [&](const Json &item) { return item.at("name") == name; });
    return row == rows.end() ? nullptr : &*row;
}
inline bool FileCommand(const std::string &name) {
    const auto *def = WorkbenchDefinition(name);
    return def && def->contains("inputStart");
}
inline bool InputSuffix(const std::string &name, const std::string &suffix) {
    return name.size() >= suffix.size() && std::equal(suffix.rbegin(), suffix.rend(), name.rbegin(),
        [](char expected, unsigned char value) { return expected == std::tolower(value); });
}
inline bool StreamedFileCommand(const std::string &command, const std::string &name) {
    return command == "liberty load" ||
           (command == "files import" && (InputSuffix(name, ".lib") || InputSuffix(name, ".lib.gz")));
}
inline bool NetlistInput(const WorkbenchCommand &command, const std::string &label) {
    const auto &name = command.m_name;
    const bool design = name == "design open" || name == "design add" || name == "compare design";
    if (design && command.m_options.contains("text") && !command.m_options.contains("name")) return true;
    return (design || name == "files import") && (InputSuffix(label, ".v") || InputSuffix(label, ".sv"));
}
inline std::string AttachmentInputKind(const std::string &command, const std::string &label) {
    if (command == "timing open" || command == "timing add") return "timing";
    if (command == "golden load") return "golden";
    if (command == "cell-config import") return "cell-config";
    if (command == "files import") {
        if (InputSuffix(label, ".json")) return "attachment-json";
        for (const auto *suffix : {".timing", ".rpt", ".log", ".sta"})
            if (InputSuffix(label, suffix)) return "timing";
    }
    return {};
}
inline Json PublicArguments(const WorkbenchCommand &command, bool hideFiles) {
    if (!hideFiles) return command.m_args;
    // Compare retains its leading A/B selector. File paths stay in the host.
    const auto count = WorkbenchDefinition(command.m_name)->at("inputStart").get<size_t>();
    return Json(command.m_args.begin(), command.m_args.begin() + count);
}
inline size_t WorkbenchValueCount(const std::string &option) {
    const auto &arity = CommandCatalogue().at("optionArity");
    return option.rfind("--", 0) == 0 ? arity.value(option.substr(2), size_t{0}) : 0;
}
inline bool IsNavigation(const Json &row, const Json &opts) {
    return row.value("supersedeable", false) &&
        (row.at("name") != "path apply" || opts.contains("from") || opts.contains("to") || opts.contains("through"));
}
inline WorkbenchCommand ParseWorkbench(const Json &argv) {
    if (!argv.is_array() || argv.size() > 150)
        throw WorkbenchError("INVALID_ARGUMENT", "Invalid argument list");
    const auto &catalog = CommandCatalogue();
    const auto &arity = catalog.at("optionArity");
    WorkbenchCommand c;
    auto &words = c.m_args;
    auto &opts = c.m_options;
    for (size_t i = 0; i < argv.size(); ++i) {
        if (!argv.at(i).is_string()) throw WorkbenchError("INVALID_ARGUMENT", "Expected string argument");
        std::string arg = argv.at(i);
        if (arg.rfind("--", 0) != 0) { words.push_back(arg); continue; }
        const auto key = arg.substr(2);
        if (!arity.contains(key) || opts.contains(key))
            throw WorkbenchError("INVALID_ARGUMENT", "Unknown or repeated option");
        const auto count = arity.at(key).get<size_t>();
        Json values = Json::array();
        for (size_t k = 0; k < count; ++k) {
            if (++i >= argv.size() || !argv[i].is_string() || (key != "filter" && argv[i] == ""))
                throw WorkbenchError("INVALID_ARGUMENT", "Expected a value for --" + key);
            values.push_back(argv[i]);
        }
        if (!count) opts[key] = true;
        else if (count == 1) opts[key] = values[0];
        else opts[key] = std::move(values);
    }
    if (words.empty()) throw WorkbenchError("INVALID_ARGUMENT", "Command required");
    c.m_name = words.front().get<std::string>();
    words.erase(words.begin());
    if (catalog.at("aliases").contains(c.m_name)) c.m_name = catalog.at("aliases").at(c.m_name);
    else if (!WorkbenchDefinition(c.m_name) && !words.empty()) {
        c.m_name += " " + words.front().get<std::string>();
        words.erase(words.begin());
    }
    const auto *row = WorkbenchDefinition(c.m_name);
    if (!row || row->at("capability") != "v1") throw WorkbenchError("UNAVAILABLE", "Unavailable command " + c.m_name);
    const auto &def = *row;
    auto invalid = [&] { throw WorkbenchError("INVALID_ARGUMENT", Field(def, "syntax")); };
    const auto side = Field(opts,"side");
    if (!side.empty() && side != "A" && side != "B") invalid();
    if (!side.empty() && !def.contains("compareSide") && !(c.m_name == "commands" && opts.value("available",false)))
        throw WorkbenchError("INVALID_SIDE", "This command does not target a Compare side");
    static const std::set<std::string> global = {"page","side","request-id","timeout","async","json","supersede","deferred"};
    if (c.m_name == "path apply" && opts.contains("local") && opts.contains("cross-hierarchy")) invalid();
    if (opts.contains("supersede") || opts.contains("deferred")) {
        if (!IsNavigation(def, opts)) invalid();
        size_t bytes = 0;
        for (const auto &word : argv) bytes += word.get_ref<const std::string &>().size();
        if (bytes > catalog.at("navigation").at("maxBytes").get<size_t>())
            throw WorkbenchError("REQUEST_LIMIT", "Navigation request too large");
        if (opts.contains("deferred")) opts["async"] = true;
    }
    const auto allowed = def.value("options",Json::array());
    for (auto it = opts.begin(); it != opts.end(); ++it)
        if (!global.count(it.key()) && std::find(allowed.begin(), allowed.end(), it.key()) == allowed.end()) invalid();
    for (const std::string key : {"timeout","page-number"}) {
        if (!opts.contains(key)) continue;
        const auto value = Field(opts,key);
        if (value.size() > (key == "timeout" ? 8u : 7u) || value[0] == '0' ||
            value.find_first_not_of("0123456789") != std::string::npos) invalid();
    }
    if (opts.contains("view") && !std::set<std::string>{"logic","standard","search-first"}.count(Field(opts,"view"))) invalid();
    if (opts.contains("on-conflict") && !std::set<std::string>{"abort","replace"}.count(Field(opts,"on-conflict"))) invalid();
    if (opts.contains("text")) {
        if (words.size() != def.at("inputStart").get<size_t>() ||
            opts.at("text").get_ref<const std::string &>().size() > ordinaryInputBytes) invalid();
        words.push_back(Field(opts,"name","pasted input"));
    }
    if (opts.contains("out") || opts.contains("download")) {
        if (!words.empty() || (opts.contains("out") && opts.contains("download"))) invalid();
        words.push_back(Field(opts, "out", "download"));
    }
    if (def.contains("alternative") && opts.contains(Field(def,"alternative"))) {
        if (!words.empty()) invalid();
    } else if (words.size() < def.at("arguments")[0].get<size_t>() || words.size() > def.at("arguments")[1].get<size_t>()) invalid();
    if (c.m_name != "fs complete" && c.m_name != "text set" && std::find(words.begin(), words.end(), Json("")) != words.end()) invalid();
    const auto enums = def.find("enums");
    if (enums != def.end()) for (auto it = enums->begin(); it != enums->end(); ++it) {
        const auto index = std::stoul(it.key());
        if (index < words.size() && std::find(it.value().begin(),it.value().end(),words[index]) == it.value().end()) invalid();
    }
    return c;
}
class WorkbenchBroker : public std::enable_shared_from_this<WorkbenchBroker> {
    struct Job;
    struct Page {
        std::string m_id, m_name, m_resume, m_connection;
        bool m_online = false, m_libertyIr = false, m_netlistIr = false, m_attachmentIr = false;
        long long m_seen = 0;
        Json m_context = Json::object();
        std::deque<std::string> m_handleOrder;
        std::map<std::string, std::string> m_pathsByHandle, m_handlesByPath;
        std::map<std::string, unsigned long long> m_eventGenerations;
#ifdef NGB_FILE_IR
        struct Reference {
            std::string m_connection;
            WorkbenchFileSnapshot m_snapshot;
        };
        std::map<std::string, Reference> m_references;
        std::deque<std::string> m_referenceOrder;
        std::shared_ptr<Job> m_restore;
        std::string m_restoreRef;
        uint64_t m_restoreIndex = 0;
        void Remember(const std::string &ref, WorkbenchFileSnapshot snapshot) {
            if (m_referenceOrder.size() == 256) {
                m_references.erase(m_referenceOrder.front());
                m_referenceOrder.pop_front();
            }
            m_referenceOrder.push_back(ref);
            m_references.emplace(ref, Reference{m_connection, std::move(snapshot)});
        }
#endif
    };
    struct Job {
        std::string m_id, m_page, m_selector, m_key, m_phase, m_output;
        bool m_interrupt = false, m_finished = false, m_overwrite = false, m_preparing = false;
        bool m_navigation = false, m_shell = false, m_internal = false;
        std::string m_supersededBy, m_interruptId;
        long long m_documentVersion = 0;
        long long m_at = 0;
        Json m_payload, m_inputs, m_side, m_result, m_error, m_scope = Json::object();
        std::map<std::string, std::shared_ptr<WorkbenchInput>> m_inputSources;
#ifdef NGB_FILE_IR
        std::map<std::string, std::shared_ptr<FileIrJob>> m_irSources;
#endif
        void ClearInputs() {
            m_inputSources.clear();
#ifdef NGB_FILE_IR
            for (auto &entry : m_irSources) entry.second->Close();
            m_irSources.clear();
#endif
        }
        size_t m_inputReads = 0;
    };
#ifdef NGB_FILE_IR
    const bool libertyIr_ = [] {
        const auto *enabled = std::getenv("NGB_EXPERIMENTAL_LIBERTY_IR");
        return enabled && std::string(enabled) == "1";
    }();
    std::shared_ptr<std::atomic<unsigned>> activeParsers_ = std::make_shared<std::atomic<unsigned>>(0);
    long long nextReplaySweep_ = 0;
    size_t openingRestores_ = 0;
    static void CloseRestore(Page &page) {
        if (!page.m_restore) return;
        page.m_restore->m_finished = true;
        page.m_restore->ClearInputs();
        page.m_restore.reset();
        page.m_restoreRef.clear();
        page.m_restoreIndex = 0;
    }
    static WorkbenchError FileIrFailure(const std::exception &error) {
        const auto *known = dynamic_cast<const WorkbenchError *>(&error);
        auto reported = known ? *known : WorkbenchError("INPUT_WORKER_EXIT", "File parser failed");
        if (!reported.m_inputDiagnostic.is_object())
            reported.m_inputDiagnostic = {{"name","InputError"}, {"code",reported.m_code}, {"message",reported.what()}};
        return reported;
    }
#else
    static constexpr bool libertyIr_ = false;
#endif
    std::vector<std::string> order_;
    std::map<std::string, Job> jobs_;
    std::string pendingIntent_;
    std::deque<std::string> expiredOrder_;
    std::set<std::string> expired_;
    std::map<std::string, Page> pages_;
    unsigned serial_ = 0;
    std::mutex mutex_;
    std::condition_variable changed_;
    WorkbenchEvents events_{[this] {
        std::lock_guard<std::mutex> lock(mutex_);
        changed_.notify_all();
    }};
    bool stopping_ = false;
    size_t maxIdlePolls_;
    std::set<std::string> waitingConnections_;
    WorkbenchFiles files_;
    std::string statePath_, owner_;
    long long (*now_)();
    size_t retainedKeyBytes_ = 0;
    bool Active(const Page &p) const {
        return p.m_online && now_() - p.m_seen < 45000;
    }
    Json Describe(const Page &p) const {
        Json r = p.m_context;
        r.update(Json{{"id", p.m_id}, {"name", p.m_name}, {"online", Active(p)}});
        return r;
    }
    Page *SelectPage(const std::string &key, Json &failure) {
        Page *selected = nullptr;
        Json live = Json::array();
        for (auto &kv : pages_) {
            if (!Active(kv.second)) continue;
            live.push_back(kv.first);
            if (key.empty() || key == kv.first || key == kv.second.m_name)
                selected = &kv.second;
        }
        if (selected && (!key.empty() || live.size() == 1)) return selected;
        const auto code = !key.empty() ? "PAGE_UNAVAILABLE" : live.empty() ? "PAGE_NOT_CONNECTED" : "PAGE_REQUIRED";
        failure = {{"version", 1}, {"status", "failed"},
                   {"error", {{"code", code}, {"message", "Choose a connected page"}, {"candidates", live}}}};
        return nullptr;
    }
    void EmitPage(const Page &p, const std::string &action) {
        Json fields = {{"documentVersion",p.m_context.value("documentVersion",0LL)}};
        for (const auto *key : {"mode","moduleName","activeSide"})
            if (p.m_context.contains(key)) fields[key] = p.m_context.at(key);
        events_.Control("page", action, p.m_id, fields);
    }
    void EmitJob(const Job &j, const std::string &action) {
        if (j.m_internal) return;
        Json fields = {{"requestId",j.m_id}, {"status",j.m_phase}, {"side",j.m_side},
                       {"documentVersion",j.m_documentVersion}};
        if (!j.m_error.is_null()) fields["error"] = j.m_error;
        if (!j.m_supersededBy.empty()) fields["supersededBy"] = j.m_supersededBy;
        events_.Control("job", action, j.m_page, fields);
    }
    void Finish(Job &j, std::string phase, Json result = nullptr, Json error = nullptr) {
        if (pendingIntent_ == j.m_id) pendingIntent_.clear();
        // A superseded request may finish before the browser grants its interrupt.
        if (!j.m_interruptId.empty()) {
            auto it = jobs_.find(j.m_interruptId);
            if (it != jobs_.end() && it->second.m_internal &&
                (it->second.m_phase == "queued" || it->second.m_phase == "delivered"))
                Finish(it->second, "cancelled", nullptr, {{"code","CANCELLED"},{"message","Navigation already finished"}});
        }
        if (j.m_phase == "executing" && phase != "unknown")
            j.m_documentVersion = pages_.at(j.m_page).m_context.value("documentVersion", 0LL);
        j.m_phase = std::move(phase);
        j.m_result = std::move(result);
        j.m_error = std::move(error);
        j.m_finished = true;
        j.m_payload = nullptr;
        j.m_inputs = nullptr;
        j.ClearInputs();
        j.m_at = now_();
        EmitJob(j, j.m_phase == "cancelled" ? "cancelled" : j.m_error.is_null() ? "completed" : "failed");
        changed_.notify_all();
    }
    void ExpireInactiveLocked() {
        for (auto &entry : pages_) {
            if (entry.second.m_online && !Active(entry.second))
                Disconnect(entry.second);
#ifdef NGB_FILE_IR
            if (entry.second.m_restore && now_() - entry.second.m_restore->m_at >= 45000)
                CloseRestore(entry.second);
#endif
        }
        if (pendingIntent_.empty()) return;
        auto &job = jobs_.at(pendingIntent_);
        if (now_() - job.m_at < CommandCatalogue().at("navigation").at("intentTtlMs").get<long long>()) return;
        const WorkbenchError error("STALE_DOCUMENT", "Deferred navigation expired");
        const auto detail = WorkbenchFailure(error).at("error");
        try {
            TerminalLog::Instance().Write("warning", "workbench.intent_expired", error.what(),
                Json{{"operation","workbench.intent"},{"requestId",job.m_id},{"code",error.m_code},{"error",detail}}.dump(),false);
        } catch (...) { /* Preserve the original outcome. */ }
        Finish(job, "failed", nullptr, detail);
    }
    void Supersede(Job &job, const Job &replacement) {
        job.m_supersededBy = replacement.m_id;
        if (job.m_phase != "executing") {
            Finish(job, "cancelled", nullptr, {{"code","CANCELLED"}, {"message","Navigation superseded"}});
            return;
        }
        const auto id = WorkbenchToken();
        job.m_interruptId = id;
        auto &interrupt = jobs_[id];
        interrupt.m_id = id;
        interrupt.m_page = job.m_page;
        interrupt.m_internal = interrupt.m_interrupt = true;
        interrupt.m_phase = "queued";
        interrupt.m_payload = {{"id",id}, {"name","activity cancel"}, {"args",Json::array({job.m_id})},
                               {"opts",{{"supersededBy",replacement.m_id}}}, {"files",Json::array()},
                               {"hasInputs",false}, {"output",false}, {"currentContext",true}};
        order_.push_back(id);
        changed_.notify_all();
    }
    void RefreshContext(Page &page, const Json &message, bool requireVersion = false) {
        auto it = message.find("context");
        if (it == message.end() && !requireVersion) return;
        if (it == message.end() || !it->is_object() || (requireVersion && !it->contains("documentVersion")))
            throw WorkbenchError("INVALID_ARGUMENT", "Expected a document context");
        auto version = it->find("documentVersion");
        if (version != it->end() && (!version->is_number_integer() || *version < 0 || *version > 9007199254740991LL))
            throw WorkbenchError("INVALID_ARGUMENT", "Expected a document version");
        if (it->value("documentVersion", 0LL) < page.m_context.value("documentVersion", 0LL))
            return;
        auto previous = std::move(page.m_context);
        page.m_context = Json::object();
        for (const char *field : {"source", "mode", "moduleName", "occurrence", "pair", "graphId", "activeSide", "documentId"})
            if (it->contains(field))
                page.m_context[field] = it->at(field);
        const auto picker = Field(*it, "pickerState");
        page.m_context["pickerState"] = picker == "open" || picker == "selected" || picker == "busy" ? picker : "closed";
        if (version != it->end()) page.m_context["documentVersion"] = *version;
        for (const auto *key : {"documentVersion","mode","moduleName","activeSide"})
            if (previous.value(key,Json()) != page.m_context.value(key,Json())) {
                EmitPage(page, "context");
                break;
            }
    }
    static void BindScope(Job &job, const Page &page) {
        job.m_documentVersion = page.m_context.value("documentVersion", 0LL);
        job.m_scope = Json::object();
        for (const char *field : {"documentId","graphId","documentVersion"})
            if (page.m_context.contains(field)) job.m_scope[field] = page.m_context.at(field);
    }
    bool RejectStale(Job &job, const Page &page) {
        const auto version = page.m_context.value("documentVersion", 0LL);
        if (!job.m_documentVersion || !version || version == job.m_documentVersion)
            return false;
        const auto name = Field(job.m_payload, "name");
        if (job.m_payload.value("currentContext",false))
            return false;
        const WorkbenchError error("STALE_DOCUMENT", "Target document changed before command execution");
        try { LogFailure(job, name, error); }
        catch (...) { /* A logging failure must not leave the stale job deliverable. */ }
        Finish(job, "failed", nullptr, WorkbenchFailure(error).at("error"));
        return true;
    }
    void RequireAvailablePageName(const std::string &name, const Page *current = nullptr) const {
        if (name.empty())
            throw WorkbenchError("NAME_CONFLICT", "Page name cannot be empty");
        if (name.size() > 1 && name.front() == 'p' &&
            name.find_first_not_of("0123456789", 1) == std::string::npos)
            throw WorkbenchError("NAME_CONFLICT", "Page IDs are reserved");
        for (const auto &entry : pages_)
            if (&entry.second != current && entry.second.m_name == name)
                throw WorkbenchError("NAME_CONFLICT", "Page name in use");
    }
    void Disconnect(Page &p) {
        if (p.m_online) EmitPage(p, "disconnected");
        p.m_online = false;
#ifdef NGB_FILE_IR
        CloseRestore(p);
#endif
        changed_.notify_all();
        p.m_handleOrder.clear();
        p.m_pathsByHandle.clear();
        p.m_handlesByPath.clear();
        for (auto &kv : jobs_)
            if (kv.second.m_page == p.m_id && !kv.second.m_finished && kv.second.m_phase != "writing")
                Finish(kv.second, kv.second.m_phase == "executing" ? "unknown" : "cancelled", nullptr,
                       {{"code", "PAGE_UNAVAILABLE"}, {"message", "Page disconnected"}});
    }
    Job *NextDelivery(Page &page, const std::string &lane) {
        for (const auto &id : order_) {
            auto &job = jobs_.at(id);
            if (job.m_page != page.m_id || job.m_finished || (!lane.empty() && job.m_interrupt != (lane == "cancel")))
                continue;
            if (job.m_phase != "queued" && job.m_phase != "delivered")
                return nullptr;
            if (RejectStale(job, page))
                continue;
            job.m_phase = "delivered";
            return &job;
        }
        return nullptr;
    }
    Json Poll(Page &page, const Json &message, std::unique_lock<std::mutex> &lock) {
        RefreshContext(page, message);
        const auto lane = Field(message,"lane");
        if (!lane.empty() && lane != "work" && lane != "cancel") throw WorkbenchError("INVALID_ARGUMENT","Invalid poll lane");
        auto *job = NextDelivery(page,lane);
        const auto duration = std::clamp(message.value("waitMs", 0LL), 0LL, 8000LL);
        const auto connection = page.m_connection;
        const auto subscriptionVersion = events_.SubscriptionVersion();
        const bool changedEvents = page.m_eventGenerations[lane] != subscriptionVersion;
        // The listener reserves worker capacity for commands and file delivery;
        // provider mode lowers this quota to leave room for both event streams.
        if (!job && !changedEvents && duration > 0 && waitingConnections_.size() < maxIdlePolls_ &&
            waitingConnections_.insert(connection + lane).second) {
            const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(duration);
            try {
                while (!job) {
                    const auto wake = changed_.wait_until(lock, deadline);
                    if (!page.m_online || page.m_connection != connection)
                        throw InterruptedWorkbenchPoll();
                    job = NextDelivery(page,lane);
                    if (wake == std::cv_status::timeout || subscriptionVersion != events_.SubscriptionVersion())
                        break;
                }
            } catch (...) {
                waitingConnections_.erase(connection + lane);
                throw;
            }
            waitingConnections_.erase(connection + lane);
        }
        const auto status = events_.Snapshot();
        page.m_eventGenerations[lane] = status.m_generation;
        if (job)
            return {{"job", job->m_payload}, {"name", page.m_name}, {"eventsSubscribed",status.m_subscribed}};
        return {{"name", page.m_name}, {"eventsSubscribed",status.m_subscribed}};
    }
    void Prune() {
        const auto now = now_();
        order_.erase(std::remove_if(order_.begin(), order_.end(),
                                    [&](const std::string &id) {
                                        const auto &job = jobs_.at(id);
                                        if (!job.m_finished || job.m_preparing || job.m_inputReads || now - job.m_at <= 600000)
                                            return false;
                                        retainedKeyBytes_ -= job.m_key.size();
                                        jobs_.erase(id);
                                        expired_.insert(id);
                                        expiredOrder_.push_back(id);
                                        return true;
                                    }),
                     order_.end());
        while (expiredOrder_.size() > 4096) {
            expired_.erase(expiredOrder_.front());
            expiredOrder_.pop_front();
        }
    }
    Job &Lookup(const std::string &id) {
        Prune();
        if (expired_.count(id))
            throw WorkbenchError("REQUEST_EXPIRED", "The receipt retention period has ended");
        auto it = jobs_.find(id);
        if (it == jobs_.end())
            throw WorkbenchError("UNKNOWN_REQUEST", "Unknown request");
        return it->second;
    }
    Json Receipt(const Job &j) {
        Json r = {{"version", 1},
                  {"protocolVersion", 1},
                  {"requestId", j.m_id},
                  {"page", j.m_page.empty() ? Json(nullptr) : Json(j.m_page)},
                  {"pageId", j.m_page.empty() ? Json(nullptr) : Json(j.m_page)},
                  {"side", j.m_side},
                  {"documentVersion", j.m_documentVersion},
                  {"status", j.m_phase}};
        if (j.m_error.is_null())
            r["result"] = j.m_result;
        else
            r["error"] = j.m_error;
        return r;
    }
    static void LogFailure(const Job &job, const std::string &operation, const std::exception &error,
                           const Json &context = Json::object()) {
        const auto detail = WorkbenchFailure(error).at("error");
        Json fields = {{"error", detail},
                       {"code", detail.at("code")},
                       {"requestId", job.m_id},
                       {"page", job.m_page},
                       {"operation", operation}};
        fields.update(job.m_scope);
        fields.update(context);
        if (!job.m_side.is_null()) fields["side"] = job.m_side;
        TerminalLog::Instance().Write("error", "workbench.failed", operation + " failed",
                                      fields.dump(-1, ' ', false, Json::error_handler_t::replace));
    }
    Json ListFiles(const fs::path &path, const std::string &filter, int number, bool browser, bool prefix,
                   std::unique_lock<std::mutex> &lock) {
        lock.unlock();
        Json result;
        try {
            result = files_.List(path, filter, number, browser, prefix);
        } catch (...) {
            lock.lock();
            throw;
        }
        lock.lock();
        return result;
    }
    Json ListForPage(Page &page, const Json &request, std::unique_lock<std::mutex> &lock) {
        const auto connection = page.m_connection;
        auto result = ListFiles(Field(request, "path"), Field(request, "filter"), request.value("number", 1),
                                true, false, lock);
        if (!page.m_online || page.m_connection != connection)
            throw WorkbenchError("PAGE_UNAVAILABLE", "Page connection expired");
        for (auto &entry : result.at("entries")) {
            if (entry["directory"] == true)
                continue;
            const auto path = (fs::path(Field(result, "path")) / Field(entry, "name")).string();
            auto known = page.m_handlesByPath.find(path);
            if (known != page.m_handlesByPath.end()) {
                entry["handle"] = known->second;
                continue;
            }
            if (page.m_handleOrder.size() >= 4096) {
                const auto oldest = page.m_handleOrder.front();
                page.m_handlesByPath.erase(page.m_pathsByHandle.at(oldest));
                page.m_pathsByHandle.erase(oldest);
                page.m_handleOrder.pop_front();
            }
            const auto handle = "ngb-file:" + WorkbenchToken();
            page.m_handleOrder.push_back(handle);
            page.m_pathsByHandle.emplace(handle, path);
            page.m_handlesByPath.emplace(path, handle);
            entry["handle"] = handle;
        }
        return result;
    }
    Json PrepareFiles(const WorkbenchCommand &c, const fs::path &cwd, Page *browser, Job &job,
                      std::unique_lock<std::mutex> &lock) {
        if (libertyIr_ && !pages_.at(job.m_page).m_libertyIr)
            throw WorkbenchError("UNAVAILABLE", "This development server requires a compatible page");
#ifdef NGB_FILE_IR
        std::vector<std::pair<std::string, WorkbenchFileSnapshot>> references;
#endif
        Json inputs = Json::array();
        size_t size = 0;
        for (size_t index = WorkbenchDefinition(c.m_name)->at("inputStart").get<size_t>(); index < c.m_args.size(); ++index) {
            if (job.m_finished)
                return Json::array();
            std::string name = c.m_args[index].get<std::string>();
            if ((!libertyIr_ || !c.m_options.contains("text")) && name.rfind("ngb-file:", 0) == 0) {
                if (!browser)
                    throw WorkbenchError("ACCESS_DENIED", "File handle requires its issuing page");
                auto handle = browser->m_pathsByHandle.find(name);
                if (handle == browser->m_pathsByHandle.end())
                    throw WorkbenchError("ACCESS_DENIED", "File handle is unavailable to this page");
                name = handle->second;
            }
            const auto label = fs::path(name).filename().string();
            if (libertyIr_ && (label.empty() || label.find_first_of("\\\r\n") != std::string::npos ||
                               name.find('\0') != std::string::npos))
                throw WorkbenchError("INVALID_ARGUMENT", "Invalid input name");
            const bool library = StreamedFileCommand(c.m_name, label);
            const bool netlist = libertyIr_ && pages_.at(job.m_page).m_netlistIr && NetlistInput(c, label);
            const auto attachment = libertyIr_ && pages_.at(job.m_page).m_attachmentIr ?
                AttachmentInputKind(c.m_name, label) : std::string{};
            if (libertyIr_ && !library && !netlist && attachment.empty())
                throw WorkbenchError("UNAVAILABLE", "Unsupported command, input kind or page capability");
            Json file;
            try {
                if (!libertyIr_ && c.m_options.contains("text"))
                    file = {{"name", name}, {"text", c.m_options.at("text")}};
                else {
                    std::shared_ptr<WorkbenchInput> source;
                    lock.unlock();
                    try {
                        if (library || libertyIr_) {
                            const auto &policy = CommandCatalogue().at("inputTransfer");
                            const auto chunk = policy.at("chunkBytes").get<size_t>();
                            if (c.m_options.contains("text"))
                                source = std::make_shared<WorkbenchInput>(label, Field(c.m_options, "text"), chunk);
                            else {
                                try {
                                    const auto maximum = library ? policy.at("maxBytes").get<uint64_t>() : ordinaryInputBytes;
                                    source = files_.OpenInput(cwd / name, browser, maximum, chunk);
                                } catch (const fs::filesystem_error &error) {
                                    if (!libertyIr_) throw;
                                    const auto code = WorkbenchFailure(error).at("error").at("code").get<std::string>();
                                    WorkbenchError safe(code, "Cannot read " + label);
                                    safe.m_inputDiagnostic = {{"name","InputError"}, {"code",code}, {"message",safe.what()}};
                                    throw safe;
                                }
                            }
                        } else file = files_.Read(cwd / name, browser);
                    } catch (...) {
                        lock.lock();
                        throw;
                    }
                    lock.lock();
                    if (job.m_finished) return Json::array();
                    if (source) {
                        if (!library) size += source->Size();
                        const auto inputId = WorkbenchToken();
                        Json descriptor = {{"id", inputId}, {"size", source->Size()}};
#ifdef NGB_FILE_IR
                        if (libertyIr_) {
                            const auto kind = library ? "liberty" : netlist ? "netlist" : attachment;
                            const bool compressed = library && !c.m_options.contains("text") && InputSuffix(label, ".gz");
                            descriptor.update(Json{{"kind",kind}, {"version",1}, {"compressed",compressed}});
                            if (netlist) {
                                const auto ref = WorkbenchToken();
                                descriptor["serverRef"] = ref;
                                if (!c.m_options.contains("text")) references.emplace_back(ref, source->Snapshot());
                            }
                            job.m_irSources.emplace(inputId, std::make_shared<FileIrJob>(
                                activeParsers_, std::move(source), inputId, kind, compressed));
                        } else
#endif
                        {
                            descriptor["chunkBytes"] = source->ChunkBytes();
                            job.m_inputSources.emplace(inputId, std::move(source));
                        }
                        file = {{"name", label}, {"source", std::move(descriptor)}};
                    }
                }
                if (file.contains("text")) size += file.at("text").get_ref<const std::string &>().size();
                if (size > 24 * 1024 * 1024)
                    throw WorkbenchError("FILE_LIMIT", "Input batch too large");
            } catch (const std::exception &e) {
                if (job.m_finished)
                    return Json::array();
                const Json error = WorkbenchFailure(e).at("error");
                if (c.m_name == "files import" && Field(error, "code") != "FILE_LIMIT" &&
                    Field(error, "code") != "ACCESS_DENIED") {
                    file = {{"name", label}, {"error", error}};
                    try { LogFailure(job, c.m_name, e, {{"fileName", label}}); }
                    catch (...) { /* Diagnostic failures cannot interrupt the rest of the batch. */ }
                } else if (c.m_name == "aig add" ||
                           (c.m_name == "design add" &&
                            Field(pages_.at(job.m_page).m_context, "mode") == "AIG")) {
                    WorkbenchError failure(Field(error, "code"), e.what());
                    failure.m_files = Json::array();
                    for (size_t i = 0; i < c.m_args.size(); i++) {
                        auto label = c.m_args[i].get<std::string>();
                        if (browser && browser->m_pathsByHandle.count(label))
                            label = browser->m_pathsByHandle.at(label);
                        failure.m_files.push_back(
                            {{"name", fs::path(label).filename().string()},
                             {"status", i == inputs.size() ? "failed" : "uncommitted"}});
                    }
                    throw failure;
                } else
                    throw;
            }
            if (job.m_finished)
                return Json::array();
            inputs.push_back(std::move(file));
        }
#ifdef NGB_FILE_IR
        // A failed preflight must not evict the current session's references.
        for (auto &ref : references) pages_.at(job.m_page).Remember(ref.first, std::move(ref.second));
#endif
        return inputs;
    }
    template <typename Source, typename Read>
    Json ReadInput(Job &job, Page &page, const Json &message, std::unique_lock<std::mutex> &lock,
                   std::map<std::string, std::shared_ptr<Source>> &sources, const char *field, Read read) {
        if (job.m_phase != "executing" || job.m_finished)
            throw WorkbenchError("INVALID_STATE", "Input unavailable for this request");
        const auto found = sources.find(Field(message, "inputId"));
        if (found == sources.end())
            throw WorkbenchError("ACCESS_DENIED", "Input belongs to another request");
        const auto source = found->second;
        const auto offsetValue = message.find(field);
        if (offsetValue == message.end() || !offsetValue->is_number_integer() ||
            (!offsetValue->is_number_unsigned() && offsetValue->get<int64_t>() < 0))
            throw WorkbenchError("INVALID_ARGUMENT", "Expected a valid input position");
        const auto offset = offsetValue->get<uint64_t>();
        const auto connection = page.m_connection;
        ++job.m_inputReads;
        lock.unlock();
        Json result;
        std::exception_ptr failure;
        try { result = read(*source, offset); }
        catch (...) { failure = std::current_exception(); }
        lock.lock();
        --job.m_inputReads;
        const auto current = sources.find(Field(message, "inputId"));
        if (job.m_finished || job.m_phase != "executing" || !page.m_online || page.m_connection != connection ||
            current == sources.end() || current->second != source)
            throw WorkbenchError("CANCELLED", "Input request is no longer active");
        if (failure) {
            try { std::rethrow_exception(failure); }
            catch (const std::exception &error) {
                auto known = dynamic_cast<const WorkbenchError *>(&error);
                if (known && !known->m_inputDiagnostic.is_object() &&
                    (known->m_code == "INVALID_ARGUMENT" || known->m_code == "INVALID_STATE")) throw;
                sources.erase(current);
                const auto record = [&](const std::exception &cause) {
                    try { LogFailure(job, Field(message,"op"), cause, {{"fileName", source->Name()}}); }
                    catch (...) { /* Diagnostics cannot replace the original read error. */ }
                };
#ifdef NGB_FILE_IR
                if constexpr (std::is_same_v<Source, FileIrJob>) {
                    source->Close();
                    auto reported = FileIrFailure(error);
                    if (reported.m_code != "ACCESS_DENIED") record(reported);
                    throw reported;
                }
#endif
                record(error);
                throw;
            }
        }
        return result;
    }
#ifdef NGB_FILE_IR
    Json RestoreOpen(Page &page, const Json &message, std::unique_lock<std::mutex> &lock) {
        const auto ref = Field(message, "serverRef");
        const auto found = page.m_references.find(ref);
        if (found == page.m_references.end() || found->second.m_connection == page.m_connection ||
            message.contains("path") || message.contains("text") || message.contains("argv"))
            throw WorkbenchError("ACCESS_DENIED", "Server reference unavailable to this connection");
        CloseRestore(page);
        const auto snapshot = found->second.m_snapshot;
        const auto connection = page.m_connection;
        // Reserve a separate slot before releasing the registry lock. A second
        // open, page reload or disconnect can invalidate this attempt mid-I/O.
        auto task = std::make_shared<Job>();
        task->m_id = WorkbenchToken();
        task->m_page = page.m_id;
        task->m_at = now_();
        task->m_phase = "reading";
        BindScope(*task, page);
        page.m_restore = task;
        ++openingRestores_;
        lock.unlock();
        std::shared_ptr<WorkbenchInput> input;
        std::exception_ptr failure;
        try {
            const auto chunk = CommandCatalogue().at("inputTransfer").at("chunkBytes").get<size_t>();
            input = files_.ReopenNetlist(snapshot, chunk);
        } catch (...) { failure = std::current_exception(); }
        lock.lock();
        --openingRestores_;
        if (task != page.m_restore || !page.m_online || page.m_connection != connection)
            throw WorkbenchError("CANCELLED", "Restore request is no longer active");
        try {
            if (failure) std::rethrow_exception(failure);
            if (!page.m_references.count(ref)) throw WorkbenchError("ACCESS_DENIED", "Server reference expired");
            const auto id = WorkbenchToken();
            const Json source = {{"id",id}, {"serverRef",ref}, {"size",input->Size()}, {"kind","netlist"},
                                 {"version",1}, {"compressed",false}};
            task->m_irSources.emplace(id, std::make_shared<FileIrJob>(activeParsers_, input, id, "netlist", false));
            task->m_phase = "executing";
            task->m_at = now_();
            page.m_restoreRef = ref;
            return {{"file",{{"name", input->Name()}, {"source",source}}}};
        } catch (const std::exception &error) {
            CloseRestore(page);
            auto reported = FileIrFailure(error);
            // The HTTP transport already owns access denials.
            if (reported.m_code != "ACCESS_DENIED") {
                try { LogFailure(*task, "restore-open", reported, {{"fileName", snapshot.m_path.filename().string()}}); }
                catch (...) { /* Reporting cannot hide a file identity failure. */ }
            }
            throw reported;
        }
    }
    Json RestoreInput(Page &page, const Json &message, std::unique_lock<std::mutex> &lock) {
        // Keep the old job alive while ReadInput drops the registry lock.
        const auto task = page.m_restore;
        if (!task || task->m_phase != "executing" || page.m_restoreRef != Field(message, "id") ||
            !task->m_irSources.count(Field(message, "inputId")))
            throw WorkbenchError("ACCESS_DENIED", "Restore input unavailable to this connection");
        if (Field(message, "op") == "restore-close") {
            CloseRestore(page);
            return Json::object();
        }
        Json result;
        try {
            result = ReadInput(*task, page, message, lock, task->m_irSources, "index",
                [](FileIrJob &source, uint64_t index) { return source.ReadFrame(index); });
        } catch (...) {
            if (task == page.m_restore && task->m_irSources.empty()) CloseRestore(page);
            throw;
        }
        if (result.value("pending",false)) task->m_at = now_();
        else if (result.at("frame").at("index") == page.m_restoreIndex) {
            ++page.m_restoreIndex;
            task->m_at = now_();
        }
        return result;
    }
#endif
    void PrepareJob(const WorkbenchCommand &command, const fs::path &cwd, Page *browser, Job &job,
                    std::unique_lock<std::mutex> &lock) {
        if (job.m_finished) {
            job.m_preparing = false;
            return;
        }
        try {
            auto inputs = FileCommand(command.m_name) ? PrepareFiles(command, cwd, browser, job, lock)
                                                      : Json::array();
            job.m_preparing = false;
            if (job.m_finished)
                return;
            auto options = command.m_options;
            if (WorkbenchDefinition(command.m_name)->value("output", false) && (options.contains("out") ||
                (!options.value("download", false) && command.m_args.at(0) != "download"))) {
                if (browser)
                    throw WorkbenchError("ACCESS_DENIED", "Use the terminal for server output");
                job.m_output = cwd / command.m_args.at(0).get<std::string>();
                job.m_overwrite = options.value("overwrite", false);
            }
            options.erase("text");
            const bool hideInput = libertyIr_ && !inputs.empty();
            if (hideInput) options.erase("name");
            job.m_inputs = std::move(inputs);
            job.m_payload = {{"id", job.m_id}, {"name", command.m_name}, {"args", PublicArguments(command, hideInput)},
                             {"opts", std::move(options)}, {"files", Json::array()},
                             {"hasInputs", !job.m_inputs.empty()}};
            const auto *definition = WorkbenchDefinition(command.m_name);
            job.m_payload["output"] = definition->value("output",false);
            if (job.m_navigation || definition->value("currentContext", false)) job.m_payload["currentContext"] = true;
            if (!job.m_side.is_null()) job.m_payload["side"] = job.m_side;
            if (definition->contains("modes")) job.m_payload["modes"] = definition->at("modes");
            job.m_phase = "queued";
            changed_.notify_all();
        } catch (const std::exception &e) {
            job.m_preparing = false;
            if (!job.m_finished) {
                try { LogFailure(job, command.m_name, e); } catch (...) {}
                Finish(job, "failed", nullptr, WorkbenchFailure(e).at("error"));
            }
        }
    }
    Json Command(const Json &b, Page *browser, std::unique_lock<std::mutex> &lock, bool shell = false) {
        auto c = ParseWorkbench(b.at("argv"));
        if (shell && !WorkbenchDefinition(c.m_name)->value("shell",false))
            throw WorkbenchError("ACCESS_DENIED", "Command unavailable over HTTP");
        const auto id = Field(c.m_options, "request-id");
        if (id.empty() || (c.m_name != "page new" && c.m_name != "page rename"))
            return Dispatch(c, b, browser, lock, shell);

        // A rename must match a replay using its old selector before resolving a page.
        const auto key = Json::array({c.m_name, c.m_args, c.m_options.value("name", Json(nullptr))}).dump();
        Prune();
        if (expired_.count(id) || jobs_.count(id)) {
            const auto &previous = Lookup(id);
            if (previous.m_key != key)
                throw WorkbenchError("REQUEST_CONFLICT", "Request ID reused");
            return Receipt(previous);
        }
        if (jobs_.size() >= 2048 || key.size() + retainedKeyBytes_ > 64 * 1024 * 1024)
            throw WorkbenchError("QUEUE_FULL", "Retained request capacity exceeded");
        auto &job = jobs_[id];
        job.m_id = id;
        job.m_key = key;
        retainedKeyBytes_ += key.size();
        order_.push_back(id);
        try {
            auto changed = Dispatch(c, b, browser, lock);
            if (changed.contains("error")) {
                job.m_phase = "failed";
                job.m_error = std::move(changed.at("error"));
                const WorkbenchError error(Field(job.m_error, "code"), Field(job.m_error, "message"));
                LogFailure(job, c.m_name, error);
            } else {
                job.m_page = Field(changed, "page");
                job.m_documentVersion = pages_.at(job.m_page).m_context.value("documentVersion", 0LL);
                job.m_phase = "committed";
                job.m_result = std::move(changed.at("result"));
            }
        } catch (const std::exception &e) {
            job.m_phase = "failed";
            job.m_error = WorkbenchFailure(e).at("error");
            LogFailure(job, c.m_name, e);
        }
        job.m_finished = true;
        job.m_at = now_();
        return Receipt(job);
    }
    Json Dispatch(WorkbenchCommand &c, const Json &b, Page *browser, std::unique_lock<std::mutex> &lock, bool shell = false) {
        auto name = c.m_name;
        auto &args = c.m_args;
        auto &opts = c.m_options;
        fs::path cwd =
            browser ? files_.DefaultPath().string() : Field(b, "cwd", fs::current_path());
        std::string first = args.empty() ? "" : args.at(0).get<std::string>();
        if (name == "commands" && opts.value("available", false)) {
            Json failure;
            const auto side = Field(opts, "side");
            const auto key = Field(opts, "page", Field(b, "page"));
            auto *page = SelectPage(key, failure);
            const auto mode = page ? Field(page->m_context, "mode") : "";
            if (page && !side.empty() && mode != "Compare")
                failure = WorkbenchFailure(WorkbenchError("INVALID_SIDE", "Only a Compare page has sides A and B"));
            if (failure.contains("error") && (!side.empty() || Field(failure.at("error"), "code") != "PAGE_NOT_CONNECTED")) {
                Job source;
                source.m_page = page ? page->m_id : key;
                source.m_id = Field(opts, "request-id", Field(b, "id"));
                if (!side.empty()) source.m_side = side;
                const auto &details = failure.at("error");
                LogFailure(source, name, WorkbenchError(Field(details, "code"), Field(details, "message")));
                return failure;
            }
            Json rows = Json::array();
            for (const auto &row : CommandCatalogue()["commands"]) {
                if (row.at("capability") != "v1") continue;
                if (row.at("target") != "page") {
                    if (side.empty()) rows.push_back(row);
                    continue;
                }
                if (!page) continue;
                const auto matches = [&](const char *key, const std::string &value) {
                    auto values = row.find(key);
                    return values == row.end() || std::find(values->begin(), values->end(), value) != values->end();
                };
                if (!matches("modes", mode) || !matches("pickerStates", Field(page->m_context, "pickerState", "closed")))
                    continue;
                auto sidePolicy = Field(row, "compareSide");
                if (side.empty() ? mode == "Compare" && sidePolicy == "required" : sidePolicy.empty()) continue;
                rows.push_back(row);
            }
            return Completed(std::move(rows), page ? Json(page->m_id) : Json(nullptr));
        }
        if (name == "commands" || name == "help") {
            auto prefix = first;
            if (args.size() > 1)
                prefix += " " + args[1].get<std::string>();
            Json rows = Json::array();
            for (const auto &row : CommandCatalogue()["commands"])
                if (Field(row, "name").rfind(prefix, 0) == 0)
                    rows.push_back(row);
            return Completed(rows);
        }
        if (std::set<std::string>{"start", "stop", "status", "cmd", "quit"}.count(name))
            throw WorkbenchError("INVALID_ARGUMENT", "Use this command at the launcher or prompt");
        if (name == "page list") {
            Json rows = Json::array();
            for (auto &kv : pages_)
                if (Active(kv.second))
                    rows.push_back(Describe(kv.second));
            return Completed(rows);
        }
        if (name == "page new") {
            if (opts.contains("name"))
                RequireAvailablePageName(Field(opts, "name"));
            if (pages_.size() >= 2048)
                throw WorkbenchError("PAGE_LIMIT", "Page limit reached");
            auto id = "p" + std::to_string(++serial_);
            auto &p = pages_[id];
            p.m_id = id;
            p.m_resume = WorkbenchToken();
            p.m_name = Field(opts, "name");
            return Completed(
                {{"id", id}, {"href", "/#ngb=" + m_pair + "&page=" + id + "&resume=" + p.m_resume}}, id);
        }
        if (name == "page wait") {
            for (const auto &entry : pages_) {
                const auto &page = entry.second;
                if ((page.m_id == first || page.m_name == first) && !Active(page))
                    return {{"version", 1}, {"protocolVersion", 1}, {"status", "waiting"},
                            {"page", page.m_id}, {"pageId", page.m_id}};
            }
        }
        if (name.rfind("job ", 0) == 0) {
            auto &j = Lookup(first);
            if (shell && !j.m_shell) throw WorkbenchError("ACCESS_DENIED", "Receipt unavailable over HTTP");
            if (name == "job cancel" && !j.m_finished) {
                if (j.m_phase == "executing" || j.m_phase == "writing")
                    throw WorkbenchError("ALREADY_EXECUTING", "Page has begun applying this command");
                Finish(j, "cancelled", nullptr,
                       {{"code", "CANCELLED"}, {"message", "Cancelled before execution"}});
            }
            return Receipt(j);
        }
        if (name == "fs roots")
            return Completed(files_.Roots());
        if (name == "fs pwd")
            return Completed({{"path", cwd.string()}});
        if (name.rfind("fs ", 0) == 0) {
            auto path = (cwd / first).lexically_normal();
            const bool complete = name == "fs complete";
            const bool directoryPrefix = first.empty() || first.back() == '/';
            const auto directory = complete && !directoryPrefix ? path.parent_path() : path;
            const auto filter = complete ? (directoryPrefix ? std::string() : path.filename().string())
                                         : Field(opts, "filter");
            auto list = ListFiles(directory, filter, std::stoi(Field(opts, "page-number", "1")),
                                  browser != nullptr, complete, lock);
            return Completed(name == "fs cd" ? Json{{"path", list["path"]}} : list);
        }
        auto key = name.rfind("page ", 0) == 0 ? first : Field(opts, "page", Field(b, "page"));
        Page *p = browser;
        if (browser)
            key = browser->m_id;
        auto id = Field(opts, "request-id", Field(b, "id", WorkbenchToken()));
        if (id.empty() || id.size() > 1024) throw WorkbenchError("INVALID_ARGUMENT", "Invalid request ID");
        const bool untargeted = opts.contains("deferred") && key.empty() && !opts.contains("side");
        Page unpaired;
        if (name.rfind("page ", 0) != 0) {
            Prune();
            if (expired_.count(id))
                throw WorkbenchError("REQUEST_EXPIRED", "The receipt retention period has ended");
            const auto previous = jobs_.find(id);
            if (previous != jobs_.end()) {
                const auto &record = previous->second;
                auto owner = pages_.find(record.m_page);
                if ((shell && !record.m_shell) || (key != record.m_selector && key != record.m_page &&
                    (key.empty() || owner == pages_.end() || key != owner->second.m_name)))
                    throw WorkbenchError("REQUEST_CONFLICT", "Request ID already used for another target");
                p = owner == pages_.end() ? &unpaired : &owner->second;
            }
        }
        if (!p) {
            Json failure;
            p = SelectPage(key, failure);
            if (!p && untargeted && Field(failure.at("error"), "code") == "PAGE_NOT_CONNECTED") p = &unpaired;
            if (!p && shell) throw WorkbenchError(Field(failure.at("error"), "code"), "Choose a connected page");
            if (!p) return failure;
        }
        if (name.rfind("page ", 0) == 0) {
            if (name == "page rename") {
                std::string label = args.at(1);
                RequireAvailablePageName(label, p);
                p->m_name = label;
            }
            return Completed(Describe(*p), p->m_id);
        }
        auto semanticOptions = opts;
        for (const char *option : {"page", "request-id", "async", "json", "timeout"})
            semanticOptions.erase(option);
        auto fingerprint = Json::array({untargeted ? Json(nullptr) : Json(p->m_id), cwd.string(), name, args, semanticOptions}).dump();
        if (jobs_.count(id)) {
            auto &j = jobs_.at(id);
            if (j.m_key != fingerprint)
                throw WorkbenchError("REQUEST_CONFLICT", "Request ID reused");
            return Receipt(j);
        }

        std::vector<Job *> replaced;
        size_t active = 0, reserved = 0;
        for (auto &entry : jobs_) {
            auto &job = entry.second;
            if (!job.m_finished || job.m_preparing) ++active;
            if (job.m_finished || !job.m_navigation || !job.m_supersededBy.empty() || job.m_page != p->m_id ||
                (p != &unpaired && !opts.contains("supersede")) || job.m_side != opts.value("side",Json())) continue;
            replaced.push_back(&job);
            if (job.m_phase == "executing") ++reserved;
        }
        if (jobs_.size() + reserved >= 2048 || active - replaced.size() + 2 * reserved >= 64)
            throw WorkbenchError("QUEUE_FULL", "Workbench queue is full");
        if (fingerprint.size() + retainedKeyBytes_ > 64 * 1024 * 1024)
            throw WorkbenchError("QUEUE_FULL", "Retained request capacity exceeded");
        auto &j = jobs_[id];
        j.m_id = id;
        j.m_key = std::move(fingerprint);
        retainedKeyBytes_ += j.m_key.size();
        j.m_page = p->m_id;
        j.m_selector = key;
        j.m_interrupt = WorkbenchDefinition(name)->value("interrupt",false);
        j.m_phase = "reading";
        j.m_preparing = true;
        BindScope(j, *p);
        j.m_at = now_();
        const auto *definition = WorkbenchDefinition(name);
        j.m_navigation = IsNavigation(*definition, opts);
        j.m_shell = definition->value("shell",false);
        if (definition->contains("sideArgument"))
            j.m_side = args.at(definition->at("sideArgument").get<size_t>());
        else if (opts.contains("side"))
            j.m_side = opts["side"];
        order_.push_back(id);
        for (auto *old : replaced) Supersede(*old, j);
        if (p == &unpaired) pendingIntent_ = id;
        EmitJob(j, "accepted");
        if (opts.value("async", false) && FileCommand(name) && !opts.contains("text")) {
            try {
                std::thread([self = shared_from_this(), command = std::move(c), cwd, browser, id]() {
                    std::unique_lock<std::mutex> guard(self->mutex_);
                    self->PrepareJob(command, cwd, browser, self->jobs_.at(id), guard);
                }).detach();
            } catch (const std::exception &e) {
                j.m_preparing = false;
                LogFailure(j, name, e);
                Finish(j, "failed", nullptr, WorkbenchFailure(e).at("error"));
            }
        } else
            PrepareJob(c, cwd, browser, j, lock);
        return Receipt(j);
    }

  public:
    const std::string m_pair = WorkbenchToken();
    WorkbenchEvents &Events() { return events_; }
#ifdef NGB_FILE_IR
    ~WorkbenchBroker() {
        for (auto &entry : jobs_) entry.second.ClearInputs();
        for (auto &entry : pages_) CloseRestore(entry.second);
    }
#endif
    WorkbenchBroker(WorkbenchFiles files, std::string statePath, std::string owner,
                    long long (*now)() = WorkbenchNow, size_t maxIdlePolls = defaultWorkbenchIdlePollLimit)
        : maxIdlePolls_(maxIdlePolls), files_(std::move(files)), statePath_(std::move(statePath)), owner_(std::move(owner)), now_(now) {
        if (!maxIdlePolls_ || maxIdlePolls_ > defaultWorkbenchIdlePollLimit)
            throw WorkbenchError("INVALID_ARGUMENT","Invalid idle workbench poll quota");
    }
    size_t WaitingPollCount() {
        std::lock_guard<std::mutex> lock(mutex_);
        return waitingConnections_.size();
    }
    void BeginShutdown() {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            stopping_ = true;
            for (auto &entry : pages_)
                if (entry.second.m_online)
                    Disconnect(entry.second);
        }
        events_.Close();
    }
    bool HasPendingFileWork() {
        std::lock_guard<std::mutex> lock(mutex_);
#ifdef NGB_FILE_IR
        if (openingRestores_ || activeParsers_->load()) return true;
#endif
        return std::any_of(jobs_.begin(), jobs_.end(), [](const auto &entry) {
            return entry.second.m_preparing || entry.second.m_inputReads || entry.second.m_phase == "writing";
        });
    }
    void ExpireInactive() {
        std::unique_lock<std::mutex> lock(mutex_);
        ExpireInactiveLocked();
#ifdef NGB_FILE_IR
        if (!libertyIr_ || now_() < nextReplaySweep_) return;
        nextReplaySweep_ = now_() + 1000;
        std::vector<std::shared_ptr<FileIrJob>> sources;
        for (const auto &entry : jobs_)
            if (entry.second.m_phase == "executing")
                for (const auto &source : entry.second.m_irSources) sources.push_back(source.second);
        lock.unlock();
        const auto now = std::chrono::steady_clock::now();
        for (const auto &source : sources) source->ExpireReplay(now);
#endif
    }
    Json Handle(const Json &b, bool admin, bool shell = false) {
        std::unique_lock<std::mutex> lock(mutex_);
        if (b.value("version", 0) != 1)
            throw WorkbenchError("PROTOCOL_VERSION", "Expected protocol version 1");
        auto op = Field(b, "op"), id = Field(b, "id");
        if (admin && op == "identity")
            return {{"version", 1}, {"stateFile", statePath_}, {"owner", owner_}, {"pid", getpid()}};
        if (stopping_)
            throw WorkbenchError("SERVER_STOPPING", "Workbench is stopping");
        ExpireInactiveLocked();
        if (admin || shell) {
            if (op == "command") {
                Json reply = Command(b, nullptr, lock, shell);
                if (!reply.contains("requestId"))
                    reply["requestId"] = Field(b, "id", WorkbenchToken());
                if (!reply.contains("side"))
                    reply["side"] = nullptr;
                if (!reply.contains("documentVersion"))
                    reply["documentVersion"] = 0;
                return reply;
            }
            if (op == "status") {
                auto &job = Lookup(id);
                if (shell && !job.m_shell) throw WorkbenchError("ACCESS_DENIED", "Receipt unavailable over HTTP");
                return Receipt(job);
            }
            throw WorkbenchError("INVALID_ARGUMENT", "Unknown control operation");
        }
        auto key = Field(b, "page");
        auto it = pages_.find(key);
        if (op == "join") {
            if (Field(b, "token") != m_pair)
                throw WorkbenchError("ACCESS_DENIED", "Pair this browser");
            if (it == pages_.end() || Field(b, "resume") != it->second.m_resume ||
                (Active(it->second) && !b.value("reload", false))) {
                if (pages_.size() >= 2048)
                    throw WorkbenchError("PAGE_LIMIT", "Page limit reached");
                key = "p" + std::to_string(++serial_);
                auto &p = pages_[key];
                p.m_id = key;
                p.m_resume = WorkbenchToken();
            } else
                Disconnect(it->second);
            auto &p = pages_.at(key);
            p.m_online = true;
            const bool acceptsFileIr = b.contains("libertyIr") && b.at("libertyIr") == 1;
            p.m_libertyIr = libertyIr_ && acceptsFileIr;
            p.m_netlistIr = p.m_libertyIr && b.contains("netlistIr") && b.at("netlistIr") == 1;
            p.m_attachmentIr = p.m_libertyIr && b.contains("attachmentIr") && b.at("attachmentIr") == 1;
            p.m_context = Json::object();
            p.m_connection = WorkbenchToken();
            p.m_seen = now_();
            if (!pendingIntent_.empty()) {
                jobs_.at(pendingIntent_).m_page = key;
                pendingIntent_.clear();
            }
            EmitPage(p, "connected");
            Json identity = {{"page", key}, {"resume", p.m_resume}, {"connection", p.m_connection}, {"cancelLane",true},
                {"eventsSubscribed",events_.Subscribed()}};
            if (acceptsFileIr) identity["fileInput"] = libertyIr_ ? "ir-v1" : "legacy";
            return identity;
        }
        if (it == pages_.end() || !it->second.m_online || it->second.m_connection != Field(b, "connection"))
            throw WorkbenchError("PAGE_UNAVAILABLE", "Page connection expired");
        auto &p = it->second;
        p.m_seen = now_();
        if (op == "leave") {
            Disconnect(p);
            return Json::object();
        }
        if (op == "pulse")
            return Json::object();
        if (op == "context-update") {
            RefreshContext(p, b, true);
            return Json::object();
        }
        if (op == "events-status") return {{"eventsSubscribed",events_.Subscribed()}};
        if (op == "events-publish") return events_.Publish(key, b.at("event"));
        if (op == "list")
            return ListForPage(p, b, lock);
        if (op == "restore-open" || op == "restore-ir" || op == "restore-close") {
#ifdef NGB_FILE_IR
            if (p.m_netlistIr) {
                if (op == "restore-open") return RestoreOpen(p, b, lock);
                return RestoreInput(p, b, lock);
            }
#endif
            throw WorkbenchError("UNAVAILABLE", "Netlist restore is unavailable");
        }
        if (op == "import") {
            auto c = ParseWorkbench(b.at("argv"));
            if (!FileCommand(c.m_name) || Field(c.m_options, "page", key) != key ||
                (libertyIr_ && c.m_options.contains("text")))
                throw WorkbenchError("ACCESS_DENIED", "Invalid picker action");
            return Command(b, &p, lock);
        }
        if (op == "poll")
            return Poll(p, b, lock);
        auto &j = Lookup(id);
        if (j.m_page != key)
            throw WorkbenchError("ACCESS_DENIED", "Job belongs to another page");
        if (op == "status" || (op == "ack" && j.m_finished))
            return Receipt(j);
        if (op == "input-chunk" || op == "input-ir") {
            if ((op == "input-ir") != libertyIr_)
                throw WorkbenchError("UNAVAILABLE", "Input protocol not enabled");
#ifdef NGB_FILE_IR
            if (libertyIr_) return ReadInput(j, p, b, lock, j.m_irSources, "index",
                [](FileIrJob &source, uint64_t index) { return source.ReadFrame(index); });
#endif
            return ReadInput(j, p, b, lock, j.m_inputSources, "offset",
                [](WorkbenchInput &source, uint64_t offset) { return source.ReadChunk(offset); });
        }
        if (op == "inputs") {
            if (j.m_phase != "delivered" && j.m_phase != "executing")
                throw WorkbenchError("INVALID_STATE", "Inputs unavailable for this request");
            return {{"files", j.m_inputs}};
        }
        if (op == "picker-files") {
            if (j.m_phase != "executing" || Field(j.m_payload, "name") != "files submit")
                throw WorkbenchError(libertyIr_ ? "INVALID_STATE" : "ACCESS_DENIED", "No active picker submission");
            if (j.m_preparing)
                throw WorkbenchError("ACCESS_DENIED", "Picker job is not available for reading");
            auto command = ParseWorkbench(b.at("argv"));
            if (!FileCommand(command.m_name) || command.m_options.contains("text") ||
                Field(command.m_options, "page", key) != key)
                throw WorkbenchError("ACCESS_DENIED", "Invalid picker action");
            j.m_preparing = true;
            j.ClearInputs();
            try {
                auto files = PrepareFiles(command, files_.DefaultPath(), &p, j, lock);
                j.m_preparing = false;
                if (j.m_finished || !p.m_online || p.m_connection != Field(b, "connection"))
                    throw WorkbenchError("CANCELLED", "Picker job is no longer active");
                if (libertyIr_) command.m_options.erase("name");
                return {{"name", command.m_name},
                        {"args", PublicArguments(command, libertyIr_)},
                        {"opts", command.m_options},
                        {"files", std::move(files)}};
            } catch (const std::exception &e) {
                j.m_preparing = false;
                j.ClearInputs();
                throw;
            }
        }
        if (op == "grant") {
            if (j.m_phase != "delivered")
                return {{"granted", j.m_phase == "executing"}};
            RefreshContext(p, b);
            if (RejectStale(j, p)) return {{"granted", false}};
            if (j.m_payload.value("currentContext", false)) BindScope(j, p);
            j.m_phase = "executing";
            return {{"granted", true}};
        }
        if (op == "ack" && j.m_phase == "writing") {
            changed_.wait(lock, [&] { return Lookup(id).m_finished; });
            return Receipt(Lookup(id));
        }
        if (op == "ack" && j.m_phase == "executing") {
            if (b.contains("error") && Field(b.at("error"), "code").empty())
                throw WorkbenchError("INVALID_ARGUMENT", "Expected a command error code");
            RefreshContext(p, b);
            const auto operation = Field(j.m_payload, "name");
            try {
                if (b.contains("error"))
                    Finish(j, Field(b.at("error"),"code") == "CANCELLED" ? "cancelled" : "failed", nullptr, b.at("error"));
                else {
                    Json result = b.at("result");
                    if (!j.m_output.empty()) {
                        const auto &text = result.at("text").get_ref<const std::string &>();
                        j.m_phase = "writing";
                        j.m_documentVersion = p.m_context.value("documentVersion", 0LL);
                        lock.unlock();
                        try {
                            result = files_.Output(j.m_output, text, j.m_overwrite);
                        } catch (...) {
                            lock.lock();
                            throw;
                        }
                        lock.lock();
                    }
                    const bool partial = result.is_object() && result.value("partial", false);
                    Finish(j, partial ? "partial" : "committed", std::move(result));
                }
            } catch (const std::exception &e) {
                LogFailure(j, operation, e);
                Finish(j, "failed", nullptr, WorkbenchFailure(e).at("error"));
            }
            return Receipt(j);
        }
        throw WorkbenchError("INVALID_STATE", "Unexpected page operation");
    }
};
} // namespace ngb
