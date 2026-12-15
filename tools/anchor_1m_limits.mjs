// Frozen inputs for the December comparison. These hashes cover the complete
// manifests, including ordered inventories, content digests and resource limits.
// The profiler independently checks the actual bytes of every referenced file.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DEFAULT_LAYOUT_PROVIDER_ID } from "../src/layout/providerDefaults.js";

export const LIMITS_VERSION = "2026-12-v1";
export const FIXED_NAMES_SHA = "f515dbe8986031e3b8647680f5db564780d246f430749516943b538676e776fa";
const fullSha = "ab3242f729a93f8e360456ae6c4c6e41be4e02676a31ea03ae70f3a522d80994";
const moduleSha = "e319d4b9c400f38f2ae3a4c3e250340faf954e266ae4c9ec60a2869a5601f638";
const narrowSha = "737fcb231483c958af3152b4d4ff28dd932ab2ad363f9628b624ade3a02503b1";
const slow = new Map([
  ["bht", ["25803163bf3e0f4d5c297dfb71e83d40f6427f06abc6deaa7ee36d2916d8fade", 620000, "bp_fe_bht_bht_idx_width_p9"]],
  ["15", [moduleSha, 600000, "bsg_mem_1rw_sync_mask_write_bit_synth_width_p15_els_p128"]],
  ...["16", "572", "620", "640"].map(width => [
    width, [width === "640" ? "9e6d97cc25fa8866192f7cc96c77c79a11a65cf473185f5c4e8fc1feb652ce70" : narrowSha,
      width === "640" ? 490000 : 600000,
      "bsg_mem_1r1w_synth_width_p" + width + "_els_p" + (width === "16" ? "64" : "2") + "_read_write_same_addr_p0_harden_p0"]
  ])
]);

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function frozenRun({ manifest, key, retry, diagnostic = false }) {
  const full = ["flat_proc", "flat_mapped", "flat_coarse", "netcard"].includes(key);
  if (!full && !["proc", "coarse", "mapped"].includes(key)) throw new Error("Unknown input");
  if (retry !== undefined && (full || !slow.has(retry))) throw new Error("Invalid standalone case");
  if (diagnostic && !retry) throw new Error("Diagnostics require a standalone case");
  const [digest, historicalMs, only] = slow.get(retry) ?? [full ? fullSha : moduleSha];
  const bytes = readFileSync(manifest);
  if (sha256(bytes) !== digest) throw new Error("Unapproved input or resource configuration");
  const spec = JSON.parse(bytes).inputs[key];
  for (const field of ["file", "library", "liberty"]) {
    if (spec[field]) spec[field] = resolve(dirname(manifest), spec[field]);
  }
  if (only) {
    if (!spec.names.includes(only)) throw new Error("Missing standalone case");
    spec.shards = 1;
    spec.timeoutMs = diagnostic ? 3600000 : historicalMs;
    delete spec.caseTimeoutMs;
  }
  const group = full ? "full" : diagnostic ? "diagnostic" : retry ? "historical" : "modules";
  return { version: LIMITS_VERSION, group, key, manifestSha256: digest, spec, only, historicalMs,
    environment: { node: "v24.16.0", v8: "13.6.233.17-node.49", mapLimit: 65530 },
    provider: DEFAULT_LAYOUT_PROVIDER_ID };
}
