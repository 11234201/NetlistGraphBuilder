// A producer may stop at the first rejection. Count records admitted before
// truncation independently of the records that remain available to readers.
export function exceededRecordBudget(stage, maximumRecords, acceptedRecords, demandAtLeast) {
  return Object.freeze({ stage, maximumRecords, acceptedRecords, demandAtLeast });
}

// Older graph snapshots only retained the diagnostic. Do not assign today's
// limits or counts to them. Name lookup may already have lost the signal ID.
export function collectionRecordBudget(facts) {
  if (facts?.recordBudget) return facts.recordBudget;
  const warning = facts?.diagnostics?.find(item => item.code === "interval.record-limit");
  return warning ? warning.recordBudget ?? Object.freeze({ stage: "collection" }) : null;
}
