"""Optional versioned snapshot RPC, operating only on immutable RTLIL copies."""
import re

from yosys_dto import mapping, object_ref, resolve_occurrence

PROTOCOL = "ngb-provider-snapshots/1.0"
MAX_SAFE = 9007199254740991


def fail(message="Invalid snapshot extension request"):
    raise ValueError(message)


def record(value, required):
    if not isinstance(value, dict) or set(value) != set(required):
        fail()
    return value


def text(value):
    if not isinstance(value, str) or not 1 <= len(value) <= 65536:
        fail()
    return value


def scope(value, design_id):
    value = record(value, ("designId", "sourceRevision", "moduleName", "rootModuleName", "occurrencePath"))
    if text(value["designId"]) != design_id:
        fail("Snapshot design is unavailable")
    if type(value["sourceRevision"]) is not int or not 1 <= value["sourceRevision"] <= MAX_SAFE:
        fail()
    text(value["moduleName"]); text(value["rootModuleName"])
    if not isinstance(value["occurrencePath"], list) or len(value["occurrencePath"]) > 64:
        fail()
    for component in value["occurrencePath"]:
        text(component)
    return dict(value, occurrencePath=list(value["occurrencePath"]))


def historical_info(snapshot, top):
    return dict(designId=snapshot["designId"], sourceRevision=snapshot["revision"], topModules=[top],
                moduleCount=len(snapshot["raw"]["modules"]), updatedAt=snapshot["updatedAt"])


def catalogue(params, design_id, top, revision, snapshots, error):
    params = record(params, ("designId", "limit", "cursor"))
    if text(params["designId"]) != design_id:
        raise error("OBJECT_NOT_FOUND", "Snapshot design is unavailable")
    if type(params["limit"]) is not int or not 1 <= params["limit"] <= 128:
        fail()
    offset = 0
    if params["cursor"] is not None:
        cursor = params["cursor"]
        if not isinstance(cursor, str) or not re.fullmatch(r"[1-9][0-9]{0,15}\.[0-9]{1,6}", cursor):
            fail("Invalid snapshot catalogue cursor")
        generation, offset = map(int, cursor.split("."))
        if generation != revision:
            raise error("STALE_REVISION", "Snapshot catalogue changed during pagination")
        if not 0 <= offset < len(snapshots):
            fail("Invalid snapshot catalogue cursor")
    ordered = sorted(snapshots.values(), key=lambda value: value["revision"])
    page = ordered[offset:offset + params["limit"]]
    next_offset = offset + len(page)
    return dict(protocol=PROTOCOL, designId=design_id, currentRevision=revision,
                snapshots=[dict(info=historical_info(item, top), sourcePass=item["pass"],
                                derivation=["hierarchy", "proc"], rawProcessCount=item["rawProcessCount"]) for item in page],
                truncated=next_offset < len(ordered),
                nextCursor=str(revision) + "." + str(next_offset) if next_offset < len(ordered) else None)


def prepare_mapping(params, design_id, get_snapshot, error):
    params = record(params, ("from", "to"))
    sources = []
    scopes = [scope(params[key], design_id) for key in ("from", "to")]
    for value in scopes:
        snapshot = get_snapshot(value["sourceRevision"])
        modules = snapshot["raw"]["modules"]
        if value["rootModuleName"] not in modules or value["moduleName"] not in modules:
            raise error("OBJECT_NOT_FOUND", "Snapshot module is unavailable")
        try:
            actual, _ = resolve_occurrence(snapshot, value["rootModuleName"], value["occurrencePath"])
        except KeyError as cause:
            raise error("OBJECT_NOT_FOUND", "Snapshot occurrence is unavailable") from cause
        if actual != value["moduleName"]:
            raise error("OBJECT_NOT_FOUND", "Snapshot module does not match the occurrence")
        sources.append(snapshot)
    return scopes, sources


def revision_mapping(scopes, snapshots, cancelled, error):
    def check():
        if cancelled.is_set():
            raise error("CANCELLED", "Snapshot mapping request cancelled")
    check()
    # A common private key permits explicitly scoped module renames. Source refs
    # below always use the real canonical module/path of each independent side.
    scoped = [dict(snapshot, raw=dict(modules={"scope": snapshot["raw"]["modules"][value["moduleName"]]}))
              for value, snapshot in zip(scopes, snapshots)]
    cells = [item["raw"]["modules"]["scope"].get("cells", {}) for item in scoped]
    if any(len(side) > 50000 for side in cells):
        raise error("BUDGET_EXCEEDED", "Snapshot mapping cell budget exceeded")
    records = mapping(*scoped, checkpoint=check)["records"]
    check()
    # Legacy structural evidence can overlap its target sets. Coalesce connected
    # hyperedges into one N:M group, avoiding order-dependent duplicate mappings.
    parent = {}
    def find(key):
        parent.setdefault(key, key)
        root = key
        while parent[root] != root:
            root = parent[root]
        while parent[key] != key:
            next_key = parent[key]; parent[key] = root; key = next_key
        return root
    for item in records:
        check()
        nodes = [(0, key) for key in item["before"]] + [(1, key) for key in item["after"]]
        if not nodes:
            continue
        root = find(nodes[0])
        for node in nodes[1:]:
            other = find(node)
            if other != root:
                parent[other] = root
    components = {}
    for node in sorted(parent):
        check()
        components.setdefault(find(node), [[], []])[node[0]].append(node[1])
    groups = []
    for index, (_, names) in enumerate(sorted(components.items(), key=lambda item: item[1])):
        check()
        refs = [[object_ref(key, "cell", value["moduleName"], value["occurrencePath"]) for key in side]
                for value, side in zip(scopes, names)]
        groups.append(dict(id="yosys-structural-" + str(index), **{"from": refs[0], "to": refs[1]}))
    return dict(protocol=PROTOCOL, mapping=dict(version=1, **{"from": scopes[0], "to": scopes[1]}, groups=groups))
