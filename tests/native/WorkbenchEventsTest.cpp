#include "WorkbenchEvents.h"
#include <atomic>
#include <future>
#include <iostream>

using ngb::Json;
namespace {
void Require(bool value, const char *message) {
    if (!value) throw std::runtime_error(message);
}
template <typename Callback> void Invalid(Callback callback) {
    try { callback(); }
    catch (const ngb::WorkbenchError &error) {
        Require(error.m_code == "INVALID_ARGUMENT" || error.m_code == "REQUEST_LIMIT", "Unexpected event validation error");
        return;
    }
    throw std::runtime_error("Invalid event input accepted");
}
Json Event(const std::string &topic = "selection") {
    return {{"topic",topic},{"side","B"},{"documentRevision",3},
        {"objectRef",{{"documentId","document"},{"kind","net"},{"localId","a[7:4]"}}},
        {"occurrencePath",Json::array({"u0","escaped/name"})}};
}
void VerifyEvents() {
    std::atomic<int> changes{0};
    ngb::WorkbenchEvents events([&] { ++changes; });
    Require(!events.Subscribed(), "No subscriber expected at startup");
    Require(!events.Publish("p1",Event()).at("eventsSubscribed"), "No unused event publication");
    auto subscription = events.Open({"selection"});
    Require(events.Subscribed() && changes == 1, "Opening must announce a subscription");
    const auto first = events.Publish("p1",Event());
    Require(first.at("eventId") == 1, "Unused publication must not allocate an ID");
    const auto batch = events.Read(subscription,0);
    Require(batch.size() == 1 && batch.at(0).at("eventId") == 1, "Expected one selection event");
    Require(batch.at(0).at("sessionId") != "" && batch.at(0).at("pageId") == "p1", "Missing event identities");
    Require(batch.at(0).at("objectRef").at("localId") == "a[7:4]", "Net span was lost");
    Require(batch.at(0).at("side") == "B" && batch.at(0).at("occurrencePath").size() == 2, "Compare context was lost");
    Require(ngb::WorkbenchEvents::Frame(batch.at(0)).find("event: selection.changed\n") != std::string::npos, "Invalid SSE frame");
    events.Publish("p2",Event("revision"));
    Require(events.Read(subscription,0).empty(), "Other topics must be filtered");
    for (int index = 0; index < 130; ++index) events.Publish("p1",Event());
    auto resumed = events.Open({"selection","revision"},"1");
    const auto replay = events.Read(resumed,0);
    Require(replay.size() == 128 && replay.at(0).at("eventId") == 5 && replay.back().at("eventId") == 132,
        "Replay must retain exactly the latest 128 events");
    Require(events.Read(resumed,0).empty(), "Replay must not repeat events");
    Invalid([&] { events.Open({"selection"},"1e2"); });
    Invalid([&] { events.Open({"selection"},"9999"); });
    for (const auto &bad : std::vector<Json>{Json(), Json::array(), Json{{"topic","hover"}},
        Json{{"topic","selection"},{"documentRevision",-1}}, Json{{"topic","selection"},{"documentRevision",1.5}}})
        Invalid([&] { events.Publish("p1",bad); });
    auto bad = Event(); bad["objectRef"]["constructor"] = Json::object();
    Invalid([&] { events.Publish("p1",bad); });
    bad = Event(); bad["side"] = "C";
    Invalid([&] { events.Publish("p1",bad); });
    bad = Event(); bad["objectRef"] = std::string(20000,'x');
    Invalid([&] { events.Publish("p1",bad); });
    bad = Event(); bad["occurrencePath"] = Json::array();
    for (int index = 0; index < 65; ++index) bad["occurrencePath"].push_back("u");
    Invalid([&] { events.Publish("p1",bad); });
    events.Release(subscription);
    events.Release(resumed);
    events.Release(resumed);
    Require(!events.Subscribed() && changes == 4, "Release must be idempotent and announce changes");
    auto waiting = events.Open({"selection"});
    auto stopped = std::async(std::launch::async,[&] { return events.Read(waiting,4000); });
    events.Close();
    Require(stopped.wait_for(std::chrono::seconds(1)) == std::future_status::ready && stopped.get().is_null(),
        "Shutdown must release an idle subscriber");
}
void VerifyRequestBoundaries() {
    int pair[2];
    Require(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0, "Cannot open subscriber socket pair");
    Require(!ngb::WorkbenchEvents::SubscriberClosed(pair[0]), "An idle subscriber is still active");
    close(pair[1]);
    Require(ngb::WorkbenchEvents::SubscriberClosed(pair[0]), "Clean unsubscribe must not trigger a heartbeat write");
    close(pair[0]);
    Require(!ngb::WorkbenchEvents::SubscriberClosed(pair[0]), "An invalid descriptor is not a clean unsubscribe");
    Require(ngb::WorkbenchEvents::Topics("/api/workbench/events") == std::set<std::string>{"selection"}, "Invalid default topics");
    Require(ngb::WorkbenchEvents::Topics("/api/workbench/events?topics=selection,revision").size() == 2, "Missing topics");
    Invalid([] { ngb::WorkbenchEvents::Topics("/api/workbench/events?topics=hover"); });
    Invalid([] { ngb::WorkbenchEvents::Topics("/api/workbench/events?topics=selection&token=secret"); });
    const auto headers = ngb::WorkbenchEvents::Headers("GET / HTTP/1.1\r\nAuthorization: Bearer safe\r\nLast-Event-ID: 1\r\n\r\n");
    Require(headers.at("authorization") == "Bearer safe" && headers.at("last-event-id") == "1", "Missing request headers");
    Invalid([] { ngb::WorkbenchEvents::Headers("GET / HTTP/1.1\r\nAuthorization: a\r\nAuthorization: b\r\n\r\n"); });
}
}
int main() {
    try { VerifyEvents(); VerifyRequestBoundaries(); }
    catch (const std::exception &error) { std::cerr << error.what() << '\n'; return 1; }
    std::cout << "Workbench events passed\n";
}
