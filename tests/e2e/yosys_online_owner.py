"""Read back the real Yosys selection before returning the original owner ticket."""
import os
import sys

sys.path.insert(0, os.environ["NGB_TEST_ADAPTER_DIR"])
import yosys_provider as adapter


original_select = adapter.Provider.select


def audited_select(self, *args, **kwargs):
    result = original_select(self, *args, **kwargs)
    # Owner commands run serially. Query the running design, independently of
    # the requested name and the GUI event, before the next owner operation.
    listing = self.session.run("tee -q -o /dev/stdout select -list")
    rows = [line.strip() for line in listing.splitlines()
            if line.strip() and not line.startswith("yosys") and "NGB_DONE_" not in line]
    result["observedSelection"] = rows[0] if len(rows) == 1 else ""
    return result


if __name__ == "__main__":
    adapter.Provider.select = audited_select
    adapter.main()
