"""Pure DTO projection for a Yosys trace's already selected source cells.

Ports remain the module interface. Internal declarations and aliases belong to
the ROI only when selected connections or explicit signal roots need them.
This does not perform another cone walk or infer missing drivers.
"""
import copy


def project_trace_module(dto, selected_cells, roots=(), checkpoint=lambda: None):
    selected = set(selected_cells)
    cells = [item for item in dto["cells"] if item["canonicalId"] in selected]
    connections = [item for item in dto["connections"] if item["cellId"] in selected]
    needed, pending = set(), []

    def require(name):
        if name not in needed:
            needed.add(name)
            pending.append(name)

    def references(signal):
        if signal is None:
            return
        checkpoint()
        kind = signal["kind"]
        if kind == "reference":
            yield signal["canonicalId"]
        elif kind == "concat":
            for item in signal["items"]:
                yield from references(item)
        elif kind == "repeat":
            # Repeated lanes depend on the same source, not count copies of it.
            yield from references(signal["item"])
        elif kind != "constant":
            raise ValueError("Unsupported trace signal kind")

    for connection in connections:
        for name in references(connection["signal"]):
            require(name)
    for root in roots:
        checkpoint()
        if root["kind"] in ("net", "port"):
            require(root["canonicalId"])

    port_names = {port["canonicalId"] for port in dto["ports"]}
    by_lvalue, interface_bindings = {}, {}
    for index, assign in enumerate(dto["assigns"]):
        lvalues = list(references(assign["lhs"]))
        for name in lvalues:
            by_lvalue.setdefault(name, []).append(index)
        if any(name in port_names for name in lvalues):
            # A second primary input can alias the canonical source name.
            # Its real driver (and output-interface aliases) must stay attached
            # when that signal is retained, even if its port was not a root.
            for name in references(assign["rhs"]):
                interface_bindings.setdefault(name, []).append(index)
    kept = set()
    position = 0
    while position < len(pending):
        name = pending[position]
        position += 1
        checkpoint()
        for index in (*by_lvalue.get(name, ()), *interface_bindings.get(name, ())):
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

    values = {**dto, "cells": cells, "connections": connections,
              "nets": [net for net in dto["nets"] if net["canonicalId"] in needed or net["canonicalId"] in port_names],
              "assigns": [assign for index, assign in enumerate(dto["assigns"]) if index in kept]}
    # A caller cannot mutate the source DTO through the derived response. Sort
    # source identities, so projection does not inherit dictionary/list order.
    result = copy.deepcopy(values)
    for field in ("cells", "ports", "nets", "assigns"):
        result[field].sort(key=lambda item: item["canonicalId"])
    result["connections"].sort(key=lambda item: (item["cellId"], item["pinId"]))
    return result
