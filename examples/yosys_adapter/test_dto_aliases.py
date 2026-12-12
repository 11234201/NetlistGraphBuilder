"""Optional DTO regressions: python3 -B examples/yosys_adapter/test_dto_aliases.py."""
import copy
import unittest

from yosys_dto import module_dto


def snapshot(wires, ports=None, cells=None):
    return dict(designId="alias-test", revision=3, rawProcessCount=0, **{"pass": "proc"},
                raw=dict(modules={"top": dict(netnames=wires, ports=ports or {}, cells=cells or {})}))


def references(signal):
    if signal["kind"] == "constant":
        return [("constant", bit) for bit in signal["bits"]]
    if signal["kind"] == "concat":
        return [bit for item in signal["items"] for bit in references(item)]
    span = signal["signalSpan"]
    if span is None:
        return [(signal["canonicalId"], None)]
    step = 1 if span["right"] >= span["left"] else -1
    return [(signal["canonicalId"], bit) for bit in range(span["left"], span["right"] + step, step)]


class AliasTests(unittest.TestCase):
    def test_partial_identity_is_omitted_but_real_alias_bits_remain(self):
        value = snapshot({"lo_y": dict(bits=list(range(10, 18)))},
                         {"swapped": dict(bits=[10, 11, 12, 13, 20, 21, 22, 23], direction="output")})
        original = copy.deepcopy(value)
        dto = module_dto(value, "top")
        aliases = [item for item in dto["assigns"] if item["lhs"]["canonicalId"] == "lo_y"]
        self.assertEqual(len(aliases), 1)
        self.assertEqual(references(aliases[0]["lhs"]), [("lo_y", bit) for bit in [3, 2, 1, 0]])
        self.assertEqual(references(aliases[0]["rhs"]), [("swapped", bit) for bit in [3, 2, 1, 0]])
        self.assertEqual(value, original)

    def test_nonzero_ascending_range_preserves_lvalue_order(self):
        value = snapshot({"ascending": dict(bits=list(range(10, 18)), offset=3, upto=1)},
                         {"out": dict(bits=[10, 11, 12, 13], direction="output")})
        aliases = module_dto(value, "top")["assigns"]
        self.assertEqual(len(aliases), 1)
        self.assertEqual(references(aliases[0]["lhs"]), [("ascending", bit) for bit in [7, 8, 9, 10]])
        self.assertEqual(references(aliases[0]["rhs"]), [("out", bit) for bit in [3, 2, 1, 0]])

    def test_constants_repeated_bits_and_escaped_scalar_keep_identity(self):
        value = snapshot({"mixed": dict(bits=[10, "0", 10, "1"]), "dbg_sig[3:0]": dict(bits=[10])},
                         {"out": dict(bits=[10], direction="output")})
        dto = module_dto(value, "top")
        aliases = {item["lhs"]["canonicalId"]: item for item in dto["assigns"]}
        self.assertEqual(references(aliases["mixed"]["rhs"]), [("constant", "1"), ("out", None), ("constant", "0"), ("out", None)])
        self.assertEqual(references(aliases["dbg_sig[3:0]"]["lhs"]), [("dbg_sig[3:0]", None)])
        self.assertTrue(aliases["dbg_sig[3:0]"]["lhs"]["escaped"])

    def test_all_identity_empty_and_permuted_inputs_are_stable(self):
        wires = {"z": dict(bits=[10, 11, 12]), "a": dict(bits=[10, 20, 12]), "empty": dict(bits=[])}
        value = snapshot(wires)
        expected = module_dto(value, "top")
        other = snapshot(dict(reversed(list(wires.items()))))
        self.assertEqual(module_dto(other, "top"), expected)
        for item in expected["assigns"]:
            self.assertTrue(all(lhs != rhs for lhs, rhs in zip(references(item["lhs"]), references(item["rhs"]))))


if __name__ == "__main__":
    unittest.main()
