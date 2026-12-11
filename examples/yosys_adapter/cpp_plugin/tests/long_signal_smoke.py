#!/usr/bin/env python3
"""Optional Linux regression: long identity x wide bus must not multiply text.

Run with the ordinary (non-sanitized) plugin. The source fixture is generated in
an inherited memfd; neither this test nor the plugin exports a temporary netlist.
Only the Yosys child receives the 512 MiB address-space cap.
"""

import argparse
import json
import os
import resource
import secrets
import subprocess
import time


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--yosys", required=True)
    parser.add_argument("--plugin", required=True)
    args = parser.parse_args()
    identifier = "long_" + "n" * 65525
    source = ("module long_signal_top (input [65535:0] \\" + identifier +
              " , output [65535:0] out); assign out = \\" + identifier + " ; endmodule\n")
    source_fd = os.memfd_create("ngb_long_signal.v", os.MFD_CLOEXEC)
    try:
        os.write(source_fd, source.encode("utf-8"))
        os.lseek(source_fd, 0, os.SEEK_SET)
        token = secrets.token_hex(32)
        environment = dict(os.environ, NGB_PROVIDER_TOKEN=token)

        def restrict_child():
            limit = 512 * 1024 * 1024
            resource.setrlimit(resource.RLIMIT_AS, (limit, limit))

        script = (f"read_verilog /proc/self/fd/{source_fd}; hierarchy -top long_signal_top; proc; "
                  "ngb_provider_start; ngb_provider_status; ngb_provider_stop")
        started = time.monotonic()
        result = subprocess.run([args.yosys, "-Q", "-T", "-m", args.plugin, "-p", script],
                                env=environment, pass_fds=(source_fd,), preexec_fn=restrict_child,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=False)
        output = result.stdout + result.stderr
        if token.encode() in output:
            raise RuntimeError("Credential appeared in host output")
        if result.returncode or b"NGB_PROVIDER_READY" not in output or b"NGB_PROVIDER_STOPPED" not in output:
            raise RuntimeError(f"Long-signal memory regression failed (exit {result.returncode})")
        print(json.dumps({"status": "passed", "identifierCharacters": len(identifier), "width": 65536,
                          "childAddressSpaceLimitMiB": 512,
                          "childPeakRssKiB": resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss,
                          "elapsedMs": round((time.monotonic() - started) * 1000)}))
    finally:
        os.close(source_fd)


if __name__ == "__main__":
    main()
