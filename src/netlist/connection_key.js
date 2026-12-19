// Internal equality keys only. Public IDs and lexicographic sort keys keep
// their JSON spelling. String lengths count UTF-16 code units, so names may
// contain any delimiter, control character or unpaired surrogate.
export function connectionKey(...fields) {
  let key = "";
  for (let i = 0; i < fields.length; i++) {
    const value = fields[i];
    if (typeof value === "string") key += value.length + ":" + value;
    else if (typeof value === "number" && Number.isFinite(value)) key += "#" + value + ":";
    // As in a JSON array, missing and non-finite fields represent null.
    else if (value == null || typeof value === "number") key += "-";
    else return JSON.stringify(fields);
  }
  return key;
}
