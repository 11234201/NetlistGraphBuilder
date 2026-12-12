import assert from "node:assert/strict";
import test from "node:test";
import { copyPathReport, defaultPathReportSort, pathRowDistances, projectPathReport } from "../../src/ui/show_path_report_model.js";
import { netlistFeature } from "../../src/domains/netlist/netlist_feature.js";

function row(id, min, max = min, extra = {}) {
  return { id, key: `cell:${id}`, label: id, displayId: `cell:${id}`, reachable: true,
    min, max, toTarget: { min, max }, ...extra };
}
const ids = (result) => result.rows.map((entry) => entry.id);

test("report defaults follow the useful distance for each section", () => {
  assert.equal(defaultPathReportSort("starts"), "longest-desc");
  assert.equal(defaultPathReportSort("ends"), "longest-desc");
  assert.equal(defaultPathReportSort("levels"), "longest-asc");
  assert.equal(defaultPathReportSort("boundaries"), "name-asc");
  const entries = [row("a", 2, 10, { toTarget: { min: 1, max: 3 } }), row("b", 1, 3, { toTarget: { min: 2, max: 10 } })];
  assert.deepEqual(ids(projectPathReport({ entries, section: "starts" })), ["b", "a"]);
  assert.deepEqual(ids(projectPathReport({ entries, section: "ends" })), ["a", "b"]);
  assert.deepEqual(ids(projectPathReport({ entries, section: "levels" })), ["b", "a"]);
  assert.deepEqual(ids(projectPathReport({ entries, section: "starts", sort: "shortest-asc" })), ["a", "b"]);
});

test("known zero, uncertain distance and no connection remain separate in both directions", () => {
  const entries = [row("no", null, null, { reachable: false, toTarget: null }),
    row("cycle", null, null, { partial: true, toTarget: null, distanceUnknown: true }), row("zero", 0), row("long", 9)];
  for (const section of ["starts", "ends", "levels"]) {
    for (const sort of ["longest-asc", "longest-desc", "name-asc", "name-desc"]) {
      const result = projectPathReport({ entries, section, sort });
      assert.deepEqual(ids(result).slice(-2), ["cycle", "no"]);
      assert.equal(result.unknownCount, 1);
      assert.equal(result.unreachableCount, 1);
    }
  }
  assert.deepEqual(pathRowDistances(entries[2]).from, { status: "known", min: 0, max: 0 });
  assert.equal(pathRowDistances(entries[1]).from.status, "unknown");
  assert.equal(pathRowDistances(entries[0]).from.status, "unreachable");
});

test("unknown connection is grouped with unknowns without inventing from-start levels", () => {
  const uncertain = row("uncertain", null, null, { reachable: false, reachabilityUnknown: true, toTarget: null, distanceUnknown: true });
  const distances = pathRowDistances(uncertain);
  assert.equal(distances.reachable, false);
  assert.equal(distances.reachabilityUnknown, true);
  assert.equal(distances.from.status, "unreachable");
  assert.equal(distances.to.status, "unknown");
  const result = projectPathReport({ entries: [row("no", null, null, { reachable: false }), uncertain, row("zero", 0)], section: "ends" });
  assert.deepEqual(ids(result), ["zero", "uncertain", "no"]);
  assert.equal(result.unknownCount, 1);
  assert.equal(result.unreachableCount, 1);
});

test("unavailable levels do not imply an unknown or unreachable connection", () => {
  const endpoint = (id, reachable, reachabilityUnknown = false) => row(id, null, null,
    { distancesAvailable: false, toTarget: null, reachable, reachabilityUnknown });
  const entries = [endpoint("u2", true), endpoint("no", false), endpoint("maybe", false, true), endpoint("u10", true)];
  const staleSource = { values: new Map() };
  for (const section of ["starts", "ends"]) {
    const result = projectPathReport({ entries, section, sourceLevels: staleSource, sort: "name-desc" });
    assert.equal(result.unknownCount, 1);
    assert.equal(result.unreachableCount, 1);
    assert.deepEqual(ids(result), ["u10", "u2", "maybe", "no"]);
    const ranges = pathRowDistances(entries[0], staleSource, section);
    assert.equal(ranges.reachable, true);
    assert.equal(ranges.to.status, "unavailable");
    assert.equal(ranges.from.status, "unavailable");
    const text = copyPathReport({ rows: result.rows, section });
    assert.match(text, /u2\tu2\t—\t—\t—\t—\treachable/);
    assert.match(text, /no\tno\t—\t—\t—\t—\tunreachable/);
    assert.match(text, /maybe\tmaybe\t—\t—\t—\t—\tunknown connection/);
  }
});

test("selected start updates from-start values and ordering while preserving remaining distances", () => {
  const entries = [row("a", 1, 9), row("b", 3, 5), row("c", 2), row("d", 4)];
  const sourceLevels = { label: "start2", values: new Map([["a", { min: 0, max: 1 }], ["b", { min: 1, max: 4 }], ["c", null]]) };
  const result = projectPathReport({ entries, section: "ends", sourceLevels });
  assert.deepEqual(ids(result), ["b", "a", "c", "d"]);
  assert.deepEqual(pathRowDistances(entries[0], sourceLevels).from, { status: "known", min: 0, max: 1 });
  assert.deepEqual(pathRowDistances(entries[0], sourceLevels).to, { status: "known", min: 1, max: 9 });
  assert.equal(pathRowDistances(entries[2], sourceLevels).from.status, "unknown");
  assert.equal(pathRowDistances(entries[3], sourceLevels).reachable, false);
  assert.deepEqual(pathRowDistances(entries[0], sourceLevels, "boundaries").from, { status: "known", min: 1, max: 9 });
});

test("natural names and canonical identities break equal distances independently of input order", () => {
  const entries = [row("u10", 2), row("u2", 2), row("second", 2, 2, { label: "SAME" }), row("first", 2, 2, { label: "same" })];
  const expected = ["first", "second", "u2", "u10"];
  for (const input of [entries, [...entries].reverse(), [entries[2], entries[0], entries[3], entries[1]]]) {
    assert.deepEqual(ids(projectPathReport({ entries: input, section: "ends" })), expected);
  }
  assert.deepEqual(ids(projectPathReport({ entries, section: "ends", sort: "name-desc" })), ["u10", "u2", "first", "second"]);
});

test("projection filters all reported rows by all terms without mutating its source", () => {
  const entries = Array.from({ length: 75 }, (_, i) => Object.freeze(row(`u${i}`, i, i, { name: `top/data${i}`, boundary: "input" })));
  const snapshot = [...entries];
  Object.freeze(entries);
  const result = projectPathReport({ entries, section: "starts", filter: "TOP/DATA7 input" });
  assert.equal(result.total, 75);
  assert.deepEqual(ids(result), ["u74", "u73", "u72", "u71", "u70", "u7"]);
  assert.equal(result.rows[0], entries[74]);
  assert.deepEqual(entries, snapshot);
  assert.deepEqual(projectPathReport({ entries, section: "starts", filter: "no such object" }),
    { rows: [], total: 75, unknownCount: 0, unreachableCount: 0 });
});

test("expanded multi-output endpoints sharing a query key still have a stable identity order", () => {
  const first = row("output:a", 3, 5, { key: "cell:both", name: "both", label: "both" });
  const second = row("output:b", 3, 5, { key: "cell:both", name: "both", label: "both" });
  for (const entries of [[first, second], [second, first]]) {
    assert.deepEqual(ids(projectPathReport({ entries, section: "starts" })), ["output:a", "output:b"]);
  }
  const copied = copyPathReport({ rows: [first, second], section: "starts" });
  assert.match(copied, /both\toutput:a\t/);
  assert.match(copied, /both\toutput:b\t/);
});

test("real netlist branch distances rank a reachable end before an end outside the selected source cone", () => {
  const document = netlistFeature.importSource({ kind: "text", name: "report.v", text:
    "module top(input a,b,output y,z); wire t; BUF p(.A(a),.Y(y)); AND2 q(.A(a),.B(b),.Y(t)); BUF r(.A(t),.Y(z)); endmodule" });
  const { path } = netlistFeature.queryView(document, { unitId: "top", mode: "whole",
    showPath: { enabled: true, starts: [], ends: ["output:y", "output:z"] } }, { transforms: { useFanoutHubs: false } });
  const starts = projectPathReport({ entries: path.starts, section: "starts" });
  assert.deepEqual(starts.rows.map((entry) => entry.label), ["a", "b"]);
  assert.deepEqual(starts.rows.map((entry) => [entry.toTarget.min, entry.toTarget.max]), [[1, 2], [2, 2]]);
  const sourceLevels = { label: "b", values: path.fromStart("input:b") };
  const ends = projectPathReport({ entries: path.ends, section: "ends", sourceLevels });
  assert.deepEqual(ends.rows.map((entry) => entry.label), ["z", "y"]);
  assert.equal(ends.unreachableCount, 1);
  const outsideSource = pathRowDistances(ends.rows[1], sourceLevels);
  assert.equal(outsideSource.from.status, "unreachable");
  assert.deepEqual(outsideSource.to, { status: "known", min: 0, max: 0 });
  assert.equal(path.nodeIds.has(ends.rows[1].displayId), true, "The other branch remains in the query and may remain visible");
});

test("real feedback distances become known for one source without changing the query result", () => {
  const document = netlistFeature.importSource({ kind: "text", name: "cycle.v", text:
    "module top(input a,output z); wire q,n; BUF loop(.A(q),.Y(q)); OR2 merge(.A(a),.B(q),.Y(n)); BUF tail(.A(n),.Y(z)); endmodule" });
  const loop = JSON.stringify(["pin", "cell:loop", "Y"]);
  const { path } = netlistFeature.queryView(document, { unitId: "top", mode: "whole",
    showPath: { enabled: true, starts: ["input:a", loop], ends: ["output:z"] } }, { transforms: { useFanoutHubs: false } });
  assert.equal(path.status, "partial");
  const end = path.ends[0];
  assert.equal(pathRowDistances(end).from.status, "unknown");
  assert.equal(projectPathReport({ entries: path.ends, section: "ends" }).unknownCount, 1);
  const direct = { label: "a", values: path.fromStart("input:a") };
  assert.deepEqual(pathRowDistances(end, direct).from, { status: "known", min: 2, max: 2 });
  assert.equal(projectPathReport({ entries: path.ends, section: "ends", sourceLevels: direct }).unknownCount, 0);
  const cyclic = { label: "loop.Y", values: path.fromStart(loop) };
  assert.equal(cyclic.values.has(end.id), true);
  assert.equal(cyclic.values.get(end.id), null);
  assert.equal(pathRowDistances(end, cyclic).from.status, "unknown");
  assert.equal(end.max, null, "Changing the displayed distance source must not mutate the query result");
});

test("real unresolved expressions retain unknown connection rather than an invented zero", () => {
  const document = netlistFeature.importSource({ kind: "text", name: "unresolved.v", text:
    "module top(input a,b,output z); BUF p(.A(a & b),.Y(z)); endmodule" });
  const { path } = netlistFeature.queryView(document, { unitId: "top", mode: "whole",
    showPath: { enabled: true, starts: ["input:a"], ends: ["output:z"] } }, { transforms: { useFanoutHubs: false } });
  assert.equal(path.status, "partial");
  assert.equal(path.starts[0].reachabilityUnknown, true);
  const distances = pathRowDistances(path.starts[0]);
  assert.equal(distances.reachabilityUnknown, true);
  assert.equal(distances.from.min, null);
  assert.equal(distances.from.max, null);
  assert.equal(projectPathReport({ entries: path.starts, section: "starts" }).unknownCount, 1);
});

test("boundaries use natural names and ignore unavailable numeric distance fields", () => {
  const entries = [{ id: "b10", label: "cut10", description: "upstream cut" }, { id: "b2", label: "cut2", description: "downstream cut" }];
  const result = projectPathReport({ entries, section: "boundaries" });
  assert.deepEqual(ids(result), ["b2", "b10"]);
  assert.equal(result.unknownCount, 0);
  assert.equal(result.unreachableCount, 0);
  assert.deepEqual(ids(projectPathReport({ entries, section: "boundaries", filter: "upstream" })), ["b10"]);
});

test("copy uses sorted complete names and plain text with stable columns and truncation context", () => {
  const entries = [row("u1", 1, 1, { name: "top/<odd>\tinput\nname", label: "mapped", copyName: "canonical" }), row("u2", 2, 10)];
  const { rows } = projectPathReport({ entries, section: "starts" });
  const text = copyPathReport({ rows, section: "starts", total: 4096, truncated: true });
  assert.match(text, /path union; levels count traversed nodes, not time/);
  assert.match(text, /Matching objects: 2 of 4096 reported objects/);
  assert.match(text, /Endpoint list truncated/);
  assert.ok(text.indexOf("u2\t") < text.indexOf("top/<odd> input name\t"));
  assert.doesNotMatch(text, /&lt;/);
  const data = text.split("\n").filter((line) => !line.startsWith("#"));
  assert.equal(data.length, 3);
  assert.ok(data.every((line) => line.split("\t").length === 7));
});

test("copied distances preserve unknown sources, unreachable and known zero", () => {
  const entries = [row("zero", 0), row("cycle", null, null, { partial: true, toTarget: null, distanceUnknown: true }),
    row("no", null, null, { reachable: false, toTarget: null })];
  const text = copyPathReport({ rows: entries, section: "ends" });
  assert.match(text, /zero\tzero\t0\t0\t0\t0\treachable/);
  assert.match(text, /cycle\tcycle\tunknown\tunknown\tunknown\tunknown\treachable/);
  assert.match(text, /no\tno\tunreachable\tunreachable\t—\t—\tunreachable/);
});

test("model failure keeps the original exception for its owning UI operation", () => {
  const original = new Error("row label failure", { cause: new Error("underlying report failure") });
  const bad = { get label() { throw original; } };
  assert.throws(() => projectPathReport({ entries: [bad], section: "starts" }), (error) => error === original);
  assert.throws(() => copyPathReport({ rows: [bad], section: "starts" }), (error) => error === original);
});
