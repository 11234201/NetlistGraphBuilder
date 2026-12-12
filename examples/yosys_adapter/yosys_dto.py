"""RTLIL JSON to the public provider DTO; no dependency on NGB parser/runtime."""
import re


def identity(name):
    escaped = not bool(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_$]*", name))
    return dict(canonicalId=name, displayName="\\" + name + " " if escaped else name, escaped=escaped)


def parameters(values):
    # RTLIL JSON binary strings are bit vectors, never decimal spellings.
    return [dict(identity(name), value=(str(len(value)) + "'b" + value if isinstance(value, str) and re.fullmatch(r"[01xz]+", value) else value))
            for name, value in sorted(values.items())]


def packed_range(wire):
    width, offset = len(wire.get("bits", [])), int(wire.get("offset", 0))
    if width <= 1 and not offset and not wire.get("upto"):
        return None
    return dict(msb=offset, lsb=offset + width - 1) if wire.get("upto") else dict(msb=offset + width - 1, lsb=offset)


def span(name, bounds):
    return None if bounds is None else dict(signalId=name, left=bounds["msb"], right=bounds["lsb"])


def object_ref(name, kind, module, occurrence):
    return dict(identity(name), kind=kind, moduleName=module, occurrencePath=list(occurrence), signalSpan=None)


def module_dto(snapshot, name, occurrence=()):
    modules, raw = snapshot["raw"]["modules"], snapshot["raw"]["modules"][name]
    wires = dict(raw.get("netnames", {}))
    for port_name, port in raw.get("ports", {}).items():
        wires.setdefault(port_name, port)
    unknown = {bit for cell in raw.get("cells", {}).values() for bits in cell.get("connections", {}).values()
               for bit in bits if type(bit) is int}
    known = {bit for wire in wires.values() for bit in wire.get("bits", []) if type(bit) is int}
    for bit in sorted(unknown - known):
        key = "$ngb$bit$" + str(bit)
        while key in wires:
            key += "$"
        wires[key] = dict(bits=[bit], hide_name=1)
    declarations = {key: packed_range(value) for key, value in wires.items()}
    bit_names = {}
    priority = lambda key: (0 if key in raw.get("ports", {}) else 2 if wires[key].get("hide_name") else 1, key)
    for key in sorted(wires, key=priority):
        bounds = declarations[key]
        for offset, bit in enumerate(wires[key].get("bits", [])):
            if type(bit) is int:
                index = 0 if bounds is None else bounds["lsb"] + (offset if bounds["msb"] >= bounds["lsb"] else -offset)
                bit_names.setdefault(bit, (key, index))

    def reference(key, left=None, right=None):
        bounds = declarations[key]
        selected = span(key, bounds) if left is None else None if bounds is None else dict(signalId=key, left=left, right=right)
        return dict(identity(key), kind="reference", signalSpan=selected)

    def signal(bits):
        if not bits:
            return None
        groups = []
        for bit in reversed(bits):
            if type(bit) is str:
                if bit not in "01xz" or len(bit) != 1:
                    raise ValueError("Unsupported RTLIL constant bit")
                if groups and groups[-1][0] == "constant":
                    groups[-1][1] += bit
                else:
                    groups.append(["constant", bit])
            else:
                key, index = bit_names[bit]
                if (groups and groups[-1][0] == "reference" and groups[-1][1] == key and
                    abs(index - groups[-1][-1]) == 1 and (len(groups[-1]) == 3 or index - groups[-1][-1] == groups[-1][-1] - groups[-1][-2])):
                    groups[-1].append(index)
                else:
                    groups.append(["reference", key, index])
        items = [dict(kind="constant", bits=group[1]) if group[0] == "constant" else reference(group[1], group[2], group[-1]) for group in groups]
        return items[0] if len(items) == 1 else dict(kind="concat", items=items)

    ports = [dict(identity(key), direction=value["direction"], range=declarations[key], signalSpan=span(key, declarations[key]))
             for key, value in sorted(raw.get("ports", {}).items())]
    nets = [dict(identity(key), range=declarations[key], signalSpan=span(key, declarations[key]),
                 declaredKind="port" if key in raw.get("ports", {}) else "wire") for key in sorted(wires)]
    cells, connections = [], []
    for key, cell in sorted(raw.get("cells", {}).items()):
        cell_type, pins = cell["type"], []
        target = modules.get(cell_type)
        pin_names = set(cell.get("connections", {})) | set(cell.get("port_directions", {})) | set((target or {}).get("ports", {}))
        for pin in sorted(pin_names):
            bits = cell.get("connections", {}).get(pin, [])
            port = (target or {}).get("ports", {}).get(pin, dict(bits=bits))
            pins.append(dict(identity(pin), direction=cell.get("port_directions", {}).get(pin, port.get("direction", "unknown")), range=packed_range(port)))
            connections.append(dict(cellId=key, pinId=pin, signal=signal(bits)))
        blackbox_value = (target or {}).get("attributes", {}).get("blackbox", "0")
        blackbox = bool(target and (int(blackbox_value, 2) if isinstance(blackbox_value, str) else int(blackbox_value)))
        cells.append(dict(identity(key), type=cell_type, isHinst=target is not None, moduleName=cell_type if target else None,
                          parameterBinding=parameters(cell.get("parameters", {})), pins=pins, blackbox=blackbox))
    assigns = []
    for key in sorted(wires):
        bits, bounds = wires[key].get("bits", []), declarations[key]
        def index_at(offset):
            return 0 if bounds is None else bounds["lsb"] + (offset if bounds["msb"] >= bounds["lsb"] else -offset)
        # A mixed alias can contain its own canonical bits. Emitting those
        # lanes as x=x invents a second physical driver and an alias cycle.
        # Keep the declaration, and emit only contiguous non-identity runs.
        start = None
        for offset in range(len(bits) + 1):
            changed = offset < len(bits) and not (type(bits[offset]) is int and
                        bit_names[bits[offset]] == (key, index_at(offset)))
            if changed and start is None:
                start = offset
            if not changed and start is not None:
                assigns.append(dict(identity("$alias$" + str(len(assigns))),
                    lhs=reference(key, index_at(offset - 1), index_at(start)), rhs=signal(bits[start:offset])))
                start = None
    diagnostic = dict(severity="info", code="yosys.snapshot-derivation",
                      message="Source pass %s; hierarchy/proc projected from a design copy; raw processes=%d" %
                              (snapshot["pass"], snapshot["rawProcessCount"]))
    return dict(identity(name), designId=snapshot["designId"], sourceRevision=snapshot["revision"], occurrencePath=list(occurrence),
                parameterBinding=parameters(raw.get("parameter_default_values", {})), ports=ports, nets=nets, cells=cells,
                connections=connections, assigns=assigns, diagnostics=[diagnostic])


def resolve_occurrence(snapshot, top, path):
    module, ancestors = top, [top]
    for part in path:
        cell = snapshot["raw"]["modules"][module].get("cells", {}).get(part)
        if not cell or cell["type"] not in snapshot["raw"]["modules"]:
            raise KeyError("Unknown hierarchical occurrence")
        module = cell["type"]
        ancestors.append(module)
    return module, ancestors


class MappingBudgetError(ValueError):
    code = "BUDGET_EXCEEDED"


def mapping(before, after, checkpoint=None):
    work = 0
    def spend(count=1):
        nonlocal work
        work += count
        if work > 1000000:
            raise MappingBudgetError("Structural mapping work budget exceeded")
        if checkpoint:
            checkpoint()
    records = []
    old_modules, new_modules = before["raw"]["modules"], after["raw"]["modules"]
    for module in sorted(set(old_modules) | set(new_modules)):
        spend()
        old, new = old_modules.get(module, {}).get("cells", {}), new_modules.get(module, {}).get("cells", {})
        def labels(raw):
            wires = dict(raw.get("netnames", {}))
            for name, port in raw.get("ports", {}).items():
                wires.setdefault(name, port)
            result = {}
            for name in sorted(wires, key=lambda key: (0 if key in raw.get("ports", {}) else 2 if wires[key].get("hide_name") else 1, key)):
                spend(len(wires[name].get("bits", [])) + 1)
                bounds = packed_range(wires[name])
                for position, bit in enumerate(wires[name].get("bits", [])):
                    if type(bit) is int:
                        index = 0 if bounds is None else bounds["lsb"] + (position if bounds["msb"] >= bounds["lsb"] else -position)
                        result.setdefault(bit, (name, index))
            return result
        old_labels, new_labels = labels(old_modules.get(module, {})), labels(new_modules.get(module, {}))
        def signature(cell, names):
            spend(sum(len(bits) + 1 for bits in cell.get("connections", {}).values()) + 1)
            return (cell["type"], cell.get("parameters", {}),
                    {pin: [names.get(bit, ("unmapped", bit)) if type(bit) is int else ("constant", bit) for bit in bits]
                     for pin, bits in cell.get("connections", {}).items()})
        old_left, new_left = set(old), set(new)
        for key in sorted(set(old) & set(new)):
            spend()
            records.append(dict(moduleName=module, before=[key], after=[key], relation="preserved" if signature(old[key], old_labels) == signature(new[key], new_labels) else "changed", evidence="canonical-name-and-net-bits"))
            old_left.discard(key); new_left.discard(key)
        # JSON backend integers are snapshot-local. Match canonical wire/index
        # identities, never numeric bit IDs across revisions.
        def driven(cell, names):
            spend(sum(len(bits) + 1 for bits in cell.get("connections", {}).values()) + 1)
            return {names[bit] for pin, bits in cell.get("connections", {}).items() if cell.get("port_directions", {}).get(pin) == "output"
                    for bit in bits if type(bit) is int and bit in names}
        old_drivers = {key: driven(old[key], old_labels) for key in old_left}
        new_drivers = {key: driven(new[key], new_labels) for key in new_left}
        by_bit = {}
        for key, bits in new_drivers.items():
            spend(len(bits) + 1)
            for bit in bits:
                by_bit.setdefault(bit, set()).add(key)
        for key in sorted(old_left):
            matches = set()
            for bit in old_drivers[key]:
                candidates = by_bit.get(bit, ())
                spend(len(candidates) + 1)
                matches.update(candidates)
            matches = sorted(matches)
            if matches:
                records.append(dict(moduleName=module, before=[key], after=matches, relation="restructured", evidence="shared-canonical-output-net-bits"))
                new_left.difference_update(matches)
            else:
                records.append(dict(moduleName=module, before=[key], after=[], relation="removed", evidence="unmatched"))
        for key in sorted(new_left):
            spend()
            records.append(dict(moduleName=module, before=[], after=[key], relation="added", evidence="unmatched"))
    return dict(designId=before["designId"], fromRevision=before["revision"], toRevision=after["revision"],
                semantics="structural mapping; not formal equivalence", records=records)
