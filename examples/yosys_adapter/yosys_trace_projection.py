"""Pure DTO projection for a Yosys trace's already selected source cells.

Ports remain the module interface. Internal declarations and aliases belong to
the ROI only when selected connections or explicit signal roots need them.
This does not perform another cone walk or infer missing drivers.
"""
import copy


def _signal_key(signal):
    span = signal.get("signalSpan")
    if not span:
        return signal["canonicalId"], -float("inf"), float("inf")
    low, high = sorted((span["left"], span["right"]))
    return signal["canonicalId"], low, high


def _binding_index(records):
    """Index intervals by start and subtree maximum end, without expanding bits."""
    records.sort()

    def build(start, stop):
        if stop - start == 1:
            return list(records[start])
        middle = (start + stop) // 2
        left, right = build(start, middle), build(middle, stop)
        return [left[0], max(left[1], right[1]), left, right]

    return build(0, len(records))


def _take_overlaps(node, low, high):
    # Each binding can extend the closure only once. Prune consumed subtrees
    # so many disjoint lane requests need no repeated scans of a wide bus.
    if not node or node[0] > high or node[1] < low:
        return
    if len(node) == 3:
        yield node[2]
        node.clear()
        return
    yield from _take_overlaps(node[2], low, high)
    yield from _take_overlaps(node[3], low, high)
    children = [child for child in node[2:] if child]
    if children:
        node[0], node[1] = children[0][0], max(child[1] for child in children)
    else:
        node.clear()


def project_trace_module(dto, selected_cells, roots=(), checkpoint=lambda: None):
    selected = set(selected_cells)
    cells = [item for item in dto["cells"] if item["canonicalId"] in selected]
    connections = [item for item in dto["connections"] if item["cellId"] in selected]
    needed, pending = set(), []

    def require(key):
        if key not in needed:
            needed.add(key)
            pending.append(key)

    def references(signal):
        if signal is None:
            return
        checkpoint()
        kind = signal["kind"]
        if kind == "reference":
            yield _signal_key(signal)
        elif kind == "concat":
            for item in signal["items"]:
                yield from references(item)
        elif kind == "repeat":
            # Repeated lanes depend on the same source, not count copies of it.
            yield from references(signal["item"])
        elif kind != "constant":
            raise ValueError("Unsupported trace signal kind")

    for connection in connections:
        for key in references(connection["signal"]):
            require(key)
    for root in roots:
        checkpoint()
        if root["kind"] in ("net", "port"):
            require(_signal_key(root))

    port_names = {port["canonicalId"] for port in dto["ports"]}
    bindings = {}
    for index, assign in enumerate(dto["assigns"]):
        lvalues = list(references(assign["lhs"]))
        for name, low, high in lvalues:
            bindings.setdefault(name, []).append((low, high, index))
        if any(name in port_names for name, _, _ in lvalues):
            # A second primary input can alias the canonical source name.
            # Its real driver (and output-interface aliases) must stay attached
            # when that signal is retained, even if its port was not a root.
            for name, low, high in references(assign["rhs"]):
                bindings.setdefault(name, []).append((low, high, index))
    indexes = {}
    kept = set()
    position = 0
    while position < len(pending):
        name, low, high = pending[position]
        position += 1
        checkpoint()
        if name in bindings:
            indexes[name] = _binding_index(bindings.pop(name))
        for index in _take_overlaps(indexes.get(name), low, high):
            checkpoint()
            if index in kept:
                continue
            kept.add(index)
            assign = dto["assigns"][index]
            # Keep all lvalue declarations of one real assignment (including
            # concatenations), every driver, constants and unresolved sources.
            for side in (assign["lhs"], assign["rhs"]):
                for dependency in references(side):
                    require(dependency)

    net_names = port_names | {name for name, _, _ in needed}
    values = {**dto, "cells": cells, "connections": connections,
              "nets": [net for net in dto["nets"] if net["canonicalId"] in net_names],
              "assigns": [assign for index, assign in enumerate(dto["assigns"]) if index in kept]}
    # A caller cannot mutate the source DTO through the derived response. Sort
    # source identities, so projection does not inherit dictionary/list order.
    result = copy.deepcopy(values)
    for field in ("cells", "ports", "nets", "assigns"):
        result[field].sort(key=lambda item: item["canonicalId"])
    result["connections"].sort(key=lambda item: (item["cellId"], item["pinId"]))
    return result
