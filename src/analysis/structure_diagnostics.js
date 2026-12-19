import { LOG_DETAIL_LIMITS } from "../foundation/log_details.js";

// The two structure features share a reconvergence result. Only the AIG
// feature also supplies a block analysis. Detail jobs have top-level work.
export function summarizeStructureWork(result, reconvergence, blocks) {
  const reasons = new Set();
  let reasonsTruncated = false;
  for (const part of [result, reconvergence, blocks]) {
    for (const reason of part?.reasons || []) {
      if (reasons.size === LOG_DETAIL_LIMITS.items && !reasons.has(reason)) {
        reasonsTruncated = true;
        break;
      }
      reasons.add(reason);
    }
  }
  return {
    reasons: [...reasons], ...(reasonsTruncated && { reasonsTruncated }),
    work: reconvergence?.work ?? result.work, stemsChecked: reconvergence?.stemsChecked,
    witnessItems: reconvergence?.witnessItems, blockWork: blocks?.work
  };
}
