#pragma once
#include "WorkbenchFiles.h"
#include "TerminalLog.h"
#include "HttpRepresentation.h"
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <deque>
#include <functional>
#include <map>
#include <mutex>
#include <set>
#include <sstream>
#include <sys/socket.h>
#include <netinet/in.h>

namespace ngb {
// The control and event planes share page authentication, but never expose the
// pairing token as an event identity. Storage and connection counts are bounded.
class WorkbenchEvents {
    std::mutex mutex_;
    std::condition_variable changed_;
    std::deque<Json> events_;
    std::map<unsigned long long, std::set<std::string>> subscriptions_;
    unsigned long long serial_ = 0, subscriberSerial_ = 0, subscriptionVersion_ = 0;
    bool closed_ = false;
    std::function<void()> onSubscriptions_;
    const std::string sessionId_ = WorkbenchToken();
    std::chrono::steady_clock::time_point lastDisconnect_{};

    static void CheckValue(const Json &value, size_t depth, size_t &count) {
        if (depth > 10 || ++count > 2048)
            throw WorkbenchError("INVALID_ARGUMENT", "Event value exceeds its structural budget");
        if (value.is_object()) for (auto item = value.begin(); item != value.end(); ++item) {
            if (item.key().size() > 128 || item.key() == "__proto__" || item.key() == "constructor" || item.key() == "prototype")
                throw WorkbenchError("INVALID_ARGUMENT", "Unsafe event field");
            CheckValue(item.value(), depth + 1, count);
        }
        else if (value.is_array()) for (const auto &item : value) CheckValue(item, depth + 1, count);
        else if (value.is_string() && value.get_ref<const std::string &>().size() > 4096)
            throw WorkbenchError("INVALID_ARGUMENT", "Event string exceeds budget");
        else if (value.is_number_float() && !std::isfinite(value.get<double>()))
            throw WorkbenchError("INVALID_ARGUMENT", "Event number must be finite");
    }
    static bool Revision(const Json &value) {
        if (!value.is_number_integer()) return false;
        if (value.is_number_unsigned()) return value.get<unsigned long long>() <= 9007199254740991ULL;
        const auto number = value.get<long long>();
        return number >= 0 && number <= 9007199254740991LL;
    }
  public:
    struct Subscription {
        unsigned long long m_id = 0, m_cursor = 0;
    };
    struct Status {
        unsigned long long m_generation = 0;
        bool m_subscribed = false;
    };
    explicit WorkbenchEvents(std::function<void()> onSubscriptions = {})
        : onSubscriptions_(std::move(onSubscriptions)) {}
    const std::string &SessionId() const { return sessionId_; }
    static std::map<std::string, std::string> Headers(const std::string &request) {
        std::istringstream input(request);
        std::map<std::string, std::string> result;
        std::string line;
        std::getline(input, line);
        while (std::getline(input, line) && !TrimHeader(line).empty()) {
            const auto colon = line.find(':');
            if (colon == std::string::npos) throw WorkbenchError("INVALID_ARGUMENT", "Malformed event request header");
            const auto name = LowerHeader(TrimHeader(line.substr(0, colon)));
            if (name != "authorization" && name != "last-event-id" && name != "origin" && name != "host") continue;
            if (result.count(name)) throw WorkbenchError("INVALID_ARGUMENT", "Duplicate event request header");
            result[name] = TrimHeader(line.substr(colon + 1));
        }
        return result;
    }
    static bool IsLoopback(int descriptor) {
        sockaddr_storage peer{};
        socklen_t length = sizeof(peer);
        if (getpeername(descriptor, reinterpret_cast<sockaddr *>(&peer), &length) != 0) return false;
        if (peer.ss_family == AF_INET)
            return (ntohl(reinterpret_cast<const sockaddr_in *>(&peer)->sin_addr.s_addr) >> 24) == 127;
        if (peer.ss_family == AF_INET6)
            return IN6_IS_ADDR_LOOPBACK(&reinterpret_cast<const sockaddr_in6 *>(&peer)->sin6_addr);
        return false;
    }
    static std::set<std::string> Topics(const std::string &target) {
        const auto query = target.find('?');
        if (query == std::string::npos) return {"selection"};
        if (target.substr(query, 8) != "?topics=" || target.find('&', query) != std::string::npos || target.back() == ',')
            throw WorkbenchError("INVALID_ARGUMENT", "Invalid event topics");
        std::set<std::string> topics;
        std::istringstream input(target.substr(query + 8));
        std::string topic;
        while (std::getline(input, topic, ',')) {
            if (topic != "selection" && topic != "revision")
                throw WorkbenchError("INVALID_ARGUMENT", "Unknown event topic");
            topics.insert(topic);
        }
        if (topics.empty()) throw WorkbenchError("INVALID_ARGUMENT", "Event topic required");
        return topics;
    }
    bool Subscribed() {
        std::lock_guard<std::mutex> lock(mutex_);
        return !subscriptions_.empty();
    }
    unsigned long long SubscriptionVersion() {
        std::lock_guard<std::mutex> lock(mutex_);
        return subscriptionVersion_;
    }
    Status Snapshot() {
        std::lock_guard<std::mutex> lock(mutex_);
        return {subscriptionVersion_,!subscriptions_.empty()};
    }
    Subscription Open(const std::set<std::string> &topics, const std::string &lastId = "") {
        Subscription result;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (closed_) throw WorkbenchError("SERVER_STOPPING", "Event service is stopping");
            if (subscriptions_.size() >= 8) throw WorkbenchError("EVENT_CAPACITY", "Event connection limit reached");
            result.m_cursor = serial_;
            if (!lastId.empty()) {
                if (lastId.size() > 16 || lastId.find_first_not_of("0123456789") != std::string::npos)
                    throw WorkbenchError("INVALID_ARGUMENT", "Invalid Last-Event-ID");
                result.m_cursor = std::stoull(lastId);
                if (result.m_cursor > serial_) throw WorkbenchError("INVALID_ARGUMENT", "Last-Event-ID is in the future");
            }
            result.m_id = ++subscriberSerial_;
            subscriptions_.emplace(result.m_id, topics);
            ++subscriptionVersion_;
        }
        if (onSubscriptions_) onSubscriptions_();
        return result;
    }
    void Release(const Subscription &subscription) {
        bool removed;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            removed = subscriptions_.erase(subscription.m_id) != 0;
            if (removed) ++subscriptionVersion_;
        }
        if (removed && onSubscriptions_) onSubscriptions_();
    }
    Json Publish(const std::string &pageId, const Json &input) {
        if (!input.is_object()) throw WorkbenchError("INVALID_ARGUMENT", "Event must be an object");
        if (input.dump().size() > 16384) throw WorkbenchError("REQUEST_LIMIT", "Event data is too large");
        size_t count = 0;
        CheckValue(input, 0, count);
        for (auto item = input.begin(); item != input.end(); ++item)
            if (!std::set<std::string>{"topic","side","documentRevision","objectRef","occurrencePath"}.count(item.key()))
                throw WorkbenchError("INVALID_ARGUMENT", "Invalid event envelope field");
        const auto topicValue = input.find("topic"), revision = input.find("documentRevision");
        if (topicValue == input.end() || !topicValue->is_string() ||
            (*topicValue != "selection" && *topicValue != "revision") ||
            revision == input.end() || !Revision(*revision) || !input.contains("objectRef") || !input.contains("occurrencePath"))
            throw WorkbenchError("INVALID_ARGUMENT", "Invalid event topic or document revision");
        const Json side = input.value("side", Json());
        if (!side.is_null() && side != "A" && side != "B")
            throw WorkbenchError("INVALID_ARGUMENT", "Invalid event side");
        const Json objectRef = input.value("objectRef", Json());
        if (!objectRef.is_null() && !objectRef.is_object())
            throw WorkbenchError("INVALID_ARGUMENT", "Invalid event object reference");
        const Json path = input.value("occurrencePath", Json::array());
        if (!path.is_array() || path.size() > 64)
            throw WorkbenchError("INVALID_ARGUMENT", "Invalid event occurrence path");
        for (const auto &part : path) if (!part.is_string() || part.get_ref<const std::string &>().size() > 1024)
            throw WorkbenchError("INVALID_ARGUMENT", "Invalid event occurrence path component");
        std::lock_guard<std::mutex> lock(mutex_);
        if (subscriptions_.empty() || closed_) return {{"eventsSubscribed",false}};
        if (serial_ >= 9007199254740991ULL) throw WorkbenchError("SERVER_STOPPING", "Event stream is unavailable");
        const auto topic = topicValue->get<std::string>();
        const auto type = topic + ".changed";
        events_.push_back({{"eventId",++serial_}, {"topic",topic}, {"type",type}, {"sessionId",sessionId_},
            {"pageId",pageId}, {"side",side}, {"documentRevision",*revision}, {"objectRef",objectRef}, {"occurrencePath",path}});
        while (events_.size() > 128) events_.pop_front();
        changed_.notify_all();
        return {{"eventId",serial_},{"eventsSubscribed",true}};
    }
    // Empty batches are heartbeats; null means shutdown or a released subscription.
    Json Read(Subscription &subscription, unsigned waitMs = 1000) {
        std::unique_lock<std::mutex> lock(mutex_);
        changed_.wait_for(lock, std::chrono::milliseconds(waitMs), [&] {
            return closed_ || !subscriptions_.count(subscription.m_id) || serial_ > subscription.m_cursor;
        });
        auto found = subscriptions_.find(subscription.m_id);
        if (closed_ || found == subscriptions_.end()) return nullptr;
        Json result = Json::array();
        for (const auto &event : events_)
            if (event.at("eventId").get<unsigned long long>() > subscription.m_cursor && found->second.count(event.at("topic")))
                result.push_back(event);
        subscription.m_cursor = serial_;
        return result;
    }
    static std::string Frame(const Json &event) {
        return "id: " + std::to_string(event.at("eventId").get<unsigned long long>()) + "\nevent: " +
            event.at("type").get<std::string>() + "\ndata: " + event.dump(-1,' ',false,Json::error_handler_t::replace) + "\n\n";
    }
    void Disconnected(int errorNumber) {
        bool report = false;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            const auto now = std::chrono::steady_clock::now();
            if (!closed_ && now - lastDisconnect_ >= std::chrono::seconds(10)) {
                lastDisconnect_ = now;
                report = true;
            }
        }
        if (report) TerminalLog::Instance().Write("warning", "events.disconnected", "Event subscriber disconnected",
            Json{{"operation","workbench.events"},{"code","events.disconnected"},
                {"error",{{"name","SystemError"},{"code",errorNumber},{"message",std::strerror(errorNumber)}}}}.dump(),false);
    }
    void Close() {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            closed_ = true;
            subscriptions_.clear();
            ++subscriptionVersion_;
        }
        changed_.notify_all();
        if (onSubscriptions_) onSubscriptions_();
    }
};
} // namespace ngb
