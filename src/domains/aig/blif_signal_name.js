// BLIF names are arbitrary tokens. Only the trailing ASCII digits encode
// a sequence number. Preserve the original digits for display.
export function blifNumberSuffix(name) {
  let start = name.length;
  while (start > 0 && name[start - 1] >= "0" && name[start - 1] <= "9") start--;
  return name.slice(start);
}
